import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runSuite, test } from './support/cases.mjs';
import { resolvePluginConfig } from '../src/plugin.js';
import type { DshLlmChunk, DshLlmService, DshLlmStreamOptions } from '../src/plugin.js';
import type { JournalLine } from './support/fake-session.js';
import { ESTIMATE_MESSAGE, ROUTE, fakeSession, step } from './support/fake-session.js';
import { cleanup, kinds } from './support/fake-mount.js';
import { dispatchOrdered, follow, orderedMount } from './support/ordered-mount.js';

function countingLlm(): { llm: DshLlmService; calls: () => number } {
  let calls = 0;
  return {
    calls: () => calls,
    llm: {
      async *stream(options: DshLlmStreamOptions): AsyncIterable<DshLlmChunk> {
        calls += 1;
        void options;
        yield { type: 'text-delta', index: 0, text: '{"1":{"keepall":true}}' };
        yield { type: 'finish', reason: 'stop' };
      },

    },
  };
}

const bigBody = (tag: string): string =>
  Array.from({ length: 60 }, (_, index) =>
    `${tag} line ${String(index).padStart(2, '0')} ${'z'.repeat(60)}`).join('\n');

const maskConfig = {
  pruneThresholdTokens: 1000,
  observationCap: { enabled: true, capBytes: 400, keepHeadLines: 1, keepTailLines: 1,
    minAgeSteps: 1, minFreedBytes: 100 },
  observationCapBarRatio: 1,
  observationCapCooldownSteps: 1,
  t1LocalTargetRatio: 0.5,
} as const;

async function preStepEvents(mountEvents: Parameters<typeof dispatchOrdered>[0], session: ReturnType<typeof fakeSession>, turn: number, stepNo: number): Promise<void> {
  await dispatchOrdered(mountEvents, 'agent/pre-step', {
    agent: { session }, messages: [], turn, step: stepNo,
    signal: new AbortController().signal,
  }, () => ({ kind: 'enter', messages: [] }));
}

test('old oversized observations are masked locally before any model ask', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cremator-mask-main-'));
  const root = join(dir, 'racoons');
  const journal: JournalLine[] = [];
  const session = fakeSession('session-mask-main', ROUTE);
  const counter = countingLlm();
  const mount = orderedMount(root, journal, {
    estimateMessage: ESTIMATE_MESSAGE, llm: counter.llm, config: { ...maskConfig },
  });
  try {
    await mount.apply();
    follow(mount, session);
    step(session, bigBody('old-a'), 'old-a', 'a.txt', 1);
    session.append('turn/end', { turn: 1 });
    step(session, bigBody('old-b'), 'old-b', 'b.txt', 2);
    session.append('turn/end', { turn: 2 });
    step(session, 'short', 'tail-c', 'c.txt', 3);
    session.append('turn/end', { turn: 3 });
    await preStepEvents(mount.events, session, 4, 2);
    const rows = kinds(journal, 'local-mask')
      .filter(row => row['status'] === 'applied');
    assert.ok(rows.length >= 1,
      `row: local-mask — a masked pass applies (journal: ${journal.map(r => r.kind).join(',')})`);
    assert.ok(Number(rows[0]?.['removedBytes'] ?? 0) > 0,
      'row: local-mask — bytes were freed');
    assert.ok(Number(rows[0]?.['reading'] ?? 0) >= 1000,
      'row: local-mask — the mask ran at or over the tier-1 bar');
    assert.equal(counter.calls(), 0, 'row: local-mask — no model ask was sent');
    assert.equal(kinds(journal, 'prune-apply').some(row => row['status'] === 'applied'), true,
      'row: local-mask — the engine applied the pass');
    const resolved = kinds(journal, 't1-local-resolved');
    assert.equal(resolved.length, 1, 'row: t1 — the local mask resolved tier 1');
    assert.equal(resolved[0]?.['reason'], 'target-met',
      'row: t1 — the terminal reading met the local target');
    const surface = JSON.stringify(session.log.map(event => event.data));
    assert.ok(surface.includes('[not retained]'),
      'row: surface — a receipt replaced the removed lines');
  } finally { await mount.close(); cleanup(dir); }
});

test('a recent oversized observation is not masked before the age threshold', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cremator-mask-young-'));
  const root = join(dir, 'racoons');
  const journal: JournalLine[] = [];
  const session = fakeSession('session-mask-young', ROUTE);
  const counter = countingLlm();
  const mount = orderedMount(root, journal, {
    estimateMessage: ESTIMATE_MESSAGE, llm: counter.llm,
    config: { ...maskConfig, observationCap: { enabled: true, capBytes: 400,
      keepHeadLines: 1, keepTailLines: 1, minAgeSteps: 4, minFreedBytes: 100 } },
  });
  try {
    await mount.apply();
    follow(mount, session);
    step(session, bigBody('young'), 'young', 'young.txt', 1);
    session.append('turn/end', { turn: 1 });
    await preStepEvents(mount.events, session, 2, 2);
    const applied = kinds(journal, 'local-mask')
      .filter(row => row['status'] === 'applied');
    assert.equal(applied.length, 0, 'row: young — no mask applies');
    const surface = JSON.stringify(session.log.map(event => event.data));
    assert.equal(surface.includes('[not retained]'), false,
      'row: young — the recent result stays whole');
  } finally { await mount.close(); cleanup(dir); }
});

test('t1Decision model turns the local mask off', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cremator-mask-model-'));
  const root = join(dir, 'racoons');
  const journal: JournalLine[] = [];
  const session = fakeSession('session-mask-model', ROUTE);
  const counter = countingLlm();
  const mount = orderedMount(root, journal, {
    estimateMessage: ESTIMATE_MESSAGE, llm: counter.llm,
    config: { ...maskConfig, t1Decision: 'model' },
  });
  try {
    await mount.apply();
    follow(mount, session);
    step(session, bigBody('old-a'), 'old-a', 'a.txt', 1);
    session.append('turn/end', { turn: 1 });
    step(session, bigBody('old-b'), 'old-b', 'b.txt', 2);
    session.append('turn/end', { turn: 2 });
    await preStepEvents(mount.events, session, 3, 2);
    assert.equal(kinds(journal, 'local-mask').length, 0,
      'row: model — no local mask runs');
    const surface = JSON.stringify(session.log.map(event => event.data));
    assert.equal(surface.includes('[not retained]'), false,
      'row: model — nothing was removed locally');
  } finally { await mount.close(); cleanup(dir); }
});

test('the observation mask and tier-1 decision keys resolve with safe defaults', () => {
  const resolved = resolvePluginConfig({});
  assert.equal(resolved.observationCap.enabled, true, 'row: config — mask is on by default');
  assert.equal(resolved.observationCap.capBytes, 8192, 'row: config — default cap');
  assert.equal(resolved.observationCap.keepHeadLines, 20, 'row: config — default head lines');
  assert.equal(resolved.observationCap.keepTailLines, 20, 'row: config — default tail lines');
  assert.equal(resolved.t1Decision, 'auto', 'row: config — tier-1 is local-first');
  assert.equal(resolved.t1LocalTargetRatio, 0.4, 'row: config — default local target');
  assert.equal(resolved.observationCapBarRatio, 1, 'row: config — default mask bar ratio');
  assert.equal(resolved.observationCapCooldownSteps, 2, 'row: config — default cooldown');
  assert.throws(() => resolvePluginConfig({ t1Decision: 'sometimes' as unknown as 'auto' }),
    /t1Decision/u, 'row: config — bad t1Decision is refused');
  assert.throws(() => resolvePluginConfig({ observationCapBarRatio: 0 }),
    /observationCapBarRatio/u, 'row: config — a zero ratio is refused');
});

runSuite('test/local-mask.test.ts');
