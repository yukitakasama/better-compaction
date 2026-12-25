import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { runSuite, test } from '../../../test/support/cases.mjs';
import { FileBlobStore } from '../src/ledger/file-blob-store.js';
import { MemoryBlobStore } from '../src/ledger/memory-blob-store.js';
import type { RecallRecord } from '../src/ledger/manifest.js';
import { buildRecallManifest, manifestSha256, recallIdFor } from '../src/ledger/manifest.js';
import { archiveTerms, SqliteLedger } from '../src/index.js';
import { initializeSchema } from '../src/ledger/schema.js';
import { searchArchive } from '../src/ledger/search-index.js';
import { sha256 } from '../src/util/hash.js';
import { applicationFixture, bytes, recallFixture } from './ledger-fixtures.js';

const clock = { nowMs: () => 100 };

async function recallWithSpans(body: string, from: number, to: number): Promise<RecallRecord> {
  const all = bytes(body);
  const slice = all.slice(from, to);
  const hash = await sha256(all);
  const manifest = buildRecallManifest('session-1', [{
    source: { nodeId: 'node-0', sha256: hash, byteLength: all.byteLength },
    blobSha256: hash,
    removedRanges: [{
      range: { startByte: from, endByteExclusive: to },
      sha256: await sha256(slice),
    }],
  }]);
  const manifestSha = await manifestSha256(manifest);
  return {
    id: recallIdFor(manifestSha), manifestSha256: manifestSha, manifest,
    parts: [{
      source: { nodeId: 'node-0', sha256: hash, byteLength: all.byteLength },
      bytes: all,
      removedRanges: [{
        range: { startByte: from, endByteExclusive: to },
        sha256: await sha256(slice),
      }],
    }],
  };
}

test('archive terms split latin words and CJK bigrams', () => {
  assert.deepEqual(archiveTerms('ERROR-42 内存 冲突 error'), ['error', '42', '内存', '冲突']);
  assert.deepEqual(archiveTerms('a b'), []);
});

test('a committed archive is searchable by its removed words', async () => {
  const ledger = await SqliteLedger.open({ databasePath: ':memory:',
    blobStore: new MemoryBlobStore(), clock });
  try {
    const body = 'the needle ERROR-42 hides in this haystack';
    const recall = await recallFixture([bytes(body)]);
    await ledger.prepare(await applicationFixture(recall));
    const hits = await ledger.searchArchives!({ sessionId: 'session-1', queries: ['needle'], k: 5 });
    assert.equal(hits.length, 1, 'row: hit — the removed body is indexed');
    const hit = hits[0]!;
    assert.equal(hit.recallId, recall.id, 'row: hit — recall id');
    assert.equal(hit.nodeId, 'node-0', 'row: hit — source node id');
    assert.equal(hit.path, 'Original body', 'row: hit — removal title names the path');
    assert.equal(hit.sha, recall.parts[0]!.source.sha256, 'row: hit — source sha256');
    assert.deepEqual(hit.ranges, [{ startByte: 0, endByteExclusive: bytes(body).byteLength }],
      'row: hit — removed byte range');
    assert.ok(hit.snippet.includes('needle'), 'row: hit — snippet shows the matched word');
    assert.ok(hit.score > 0, 'row: hit — score is positive');
    assert.deepEqual(await ledger.searchArchives!({ sessionId: 'session-1',
      queries: ['missingword'], k: 5 }), [], 'row: miss — nothing matches');
  } finally { await ledger.close(); }
});

test('only the removed spans are indexed, not the kept body', async () => {
  const ledger = await SqliteLedger.open({ databasePath: ':memory:',
    blobStore: new MemoryBlobStore(), clock });
  try {
    const body = 'keep this SECRET middle kept tail';
    const recall = await recallWithSpans(body, 10, 16);
    await ledger.prepare(await applicationFixture(recall));
    const found = await ledger.searchArchives!({ sessionId: 'session-1',
      queries: ['secret'], k: 5 });
    assert.equal(found.length, 1, 'row: spans — the removed slice is indexed');
    assert.deepEqual(found[0]!.ranges, [{ startByte: 10, endByteExclusive: 16 }],
      'row: spans — the hit reports the removed range');
    assert.deepEqual(await ledger.searchArchives!({ sessionId: 'session-1',
      queries: ['keep'], k: 5 }), [], 'row: spans — kept text is not indexed');
  } finally { await ledger.close(); }
});

test('multiple queries merge by best score and keep k hits', async () => {
  const ledger = await SqliteLedger.open({ databasePath: ':memory:',
    blobStore: new MemoryBlobStore(), clock });
  try {
    for (const [index, body] of ['alpha alpha beta', 'beta only', 'gamma'].entries()) {
      await ledger.prepare({ ...await applicationFixture(await recallFixture([bytes(body)])),
        eventId: `event-${String(index)}` });
    }
    const hits = await ledger.searchArchives!({ sessionId: 'session-1',
      queries: ['alpha', 'beta'], k: 2 });
    assert.equal(hits.length, 2, 'row: merge — k limits the result');
    assert.ok(hits[0]!.snippet.includes('alpha'), 'row: merge — the best score leads');
  } finally { await ledger.close(); }
});

test('the archive index is derived and rebuilds on the next search', async () => {
  const root = mkdtempSync(join(tmpdir(), 'racoons-search-'));
  const databasePath = join(root, 'ledger.sqlite');
  const store = new FileBlobStore(join(root, 'blobs'));
  const first = await SqliteLedger.open({ databasePath, blobStore: store, clock });
  let recallId: string;
  try {
    const recall = await recallFixture([bytes('rebuildable needle body')]);
    recallId = recall.id;
    await first.prepare(await applicationFixture(recall));
    assert.equal((await first.searchArchives!({ sessionId: 'session-1',
      queries: ['needle'], k: 5 })).length, 1, 'row: rebuild — indexed after commit');
  } finally { await first.close(); }
  const raw = new DatabaseSync(databasePath);
  try {
    raw.exec('DELETE FROM archive_terms');
    raw.exec('DELETE FROM archive_docs');
  } finally { raw.close(); }
  const second = await SqliteLedger.open({ databasePath, blobStore: store, clock });
  try {
    const hits = await second.searchArchives!({ sessionId: 'session-1',
      queries: ['rebuildable'], k: 5 });
    assert.equal(hits.length, 1, 'row: rebuild — the next search rebuilds the index');
    assert.equal(hits[0]!.recallId, recallId, 'row: rebuild — the same recall is found');
  } finally { await second.close(); rmSync(root, { recursive: true, force: true }); }
});

test('searchArchive needs an initialized schema', () => {
  const db = new DatabaseSync(':memory:');
  try {
    initializeSchema(db);
    assert.deepEqual(searchArchive(db, { sessionId: 'session-1', query: 'needle' }), []);
  } finally { db.close(); }
});

runSuite('packages/core/test/ledger-search-index.test.ts');
