import type { DatabaseSync } from 'node:sqlite';
import type { Bytes, RecallId, SessionId } from '../types/identity.js';
import type { BlobStore } from './blob-store.js';
import { asRow, text } from './rows.js';

/**
 * A searchable archive document: one recall part, with the bytes that were
 * removed from its source. The index is derived data: it is filled when the
 * ledger commits an application and can be thrown away and rebuilt from the
 * recalls, parts and removed spans at any time.
 */
export const ARCHIVE_DOCS = 'archive_docs';
export const ARCHIVE_TERMS = 'archive_terms';

export const ARCHIVE_SEARCH_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS archive_docs (
    doc_id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    recall_id TEXT NOT NULL REFERENCES recalls(recall_id),
    part_index INTEGER NOT NULL CHECK (part_index >= 0),
    path TEXT NOT NULL,
    title TEXT NOT NULL,
    sha256 TEXT NOT NULL CHECK (length(sha256) = 64),
    byte_length INTEGER NOT NULL CHECK (byte_length >= 0),
    text TEXT NOT NULL,
    UNIQUE (recall_id, part_index)
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS archive_terms (
    doc_id INTEGER NOT NULL REFERENCES archive_docs(doc_id),
    term TEXT NOT NULL,
    hits INTEGER NOT NULL CHECK (hits > 0),
    PRIMARY KEY (doc_id, term)
  ) STRICT`,
  `CREATE INDEX IF NOT EXISTS archive_terms_term ON archive_terms(term)`,
  `CREATE INDEX IF NOT EXISTS archive_docs_session ON archive_docs(session_id)`,
];

export interface ArchiveSearchRange {
  readonly startByte: number;
  readonly endByteExclusive: number;
}

export interface ArchiveSearchHit {
  readonly recallId: RecallId;
  /** The removal title: usually the source path a reader recognizes. */
  readonly path: string;
  /** The source node id the removed bytes came from. */
  readonly nodeId: string;
  readonly ranges: readonly ArchiveSearchRange[];
  readonly snippet: string;
  readonly sha: string;
  readonly score: number;
}

export interface ArchiveSearchQuery {
  readonly sessionId: SessionId;
  readonly query: string;
  readonly limit?: number;
}

export interface ArchiveSearchRequest {
  readonly sessionId: SessionId;
  readonly queries: readonly string[];
  readonly k?: number;
}

const CJK = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/u;
const WORD = /[\p{L}\p{N}_]+/gu;
const MAX_TEXT_BYTES = 4 * 1024 * 1024;

function cjkBigrams(run: string): string[] {
  const chars = [...run];
  if (chars.length === 1) return [chars[0]!];
  const grams: string[] = [];
  for (let index = 0; index + 1 < chars.length; index += 1) {
    grams.push(chars[index]! + chars[index + 1]!);
  }
  return grams;
}

function runTerms(run: string): string[] {
  if (CJK.test(run)) {
    // Mixed CJK/latin runs are split so each side is indexed by its own rule.
    const terms: string[] = [];
    let chunk = '';
    let cjk = false;
    for (const char of run) {
      const isCjk = CJK.test(char);
      if (chunk !== '' && isCjk !== cjk) {
        if (cjk) terms.push(...cjkBigrams(chunk));
        else if (chunk.length >= 2) terms.push(chunk);
        chunk = '';
      }
      chunk += char;
      cjk = isCjk;
    }
    if (cjk) terms.push(...cjkBigrams(chunk));
    else if (chunk.length >= 2) terms.push(chunk);
    return terms;
  }
  return run.length >= 2 ? [run] : [];
}

/** Every occurrence of every term, for frequency ranking. */
function termOccurrences(input: string): string[] {
  const terms: string[] = [];
  for (const match of input.normalize('NFKC').toLowerCase().matchAll(WORD)) {
    terms.push(...runTerms(match[0]));
  }
  return terms;
}

/** Lower-cased words and CJK bigrams: the terms a query and a document share. */
export function archiveTerms(input: string): string[] {
  return [...new Set(termOccurrences(input))];
}

function termCounts(text: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const term of termOccurrences(text)) counts.set(term, (counts.get(term) ?? 0) + 1);
  return counts;
}

function decodeSlice(bytes: Bytes): string {
  return new TextDecoder('utf-8').decode(bytes);
}

export function ensureArchiveSearchSchema(db: DatabaseSync): void {
  for (const statement of ARCHIVE_SEARCH_STATEMENTS) db.exec(statement);
}

interface IndexPartRow {
  readonly recallId: string;
  readonly partIndex: number;
  readonly sessionId: string;
  readonly path: string;
  readonly title: string;
  readonly sha256: string;
  readonly byteLength: number;
  readonly blobSha256: string;
}

interface SpanRow {
  readonly startByte: number;
  readonly endByteExclusive: number;
}

function indexPartIds(db: DatabaseSync, where: string, params: readonly string[]):
  readonly IndexPartRow[] {
  const rows = db.prepare(`SELECT ar.recall_id AS recall_id, ar.title AS title,
      ap.session_id AS session_id, rp.part_index AS part_index,
      rp.source_node_id AS source_node_id, rp.source_sha256 AS source_sha256,
      rp.source_byte_length AS source_byte_length, rp.blob_sha256 AS blob_sha256
    FROM application_removals ar
    JOIN applications ap ON ap.intent_id = ar.intent_id
    JOIN recall_parts rp ON rp.recall_id = ar.recall_id
    WHERE ${where}
    ORDER BY ap.created_at_ms, ap.intent_id, rp.recall_id, rp.part_index`).all(...params);
  const seen = new Set<string>();
  const parts: IndexPartRow[] = [];
  for (const raw of rows) {
    const row = asRow(raw, 'archive index');
    const recallId = text(row, 'recall_id');
    const partIndex = Number(row['part_index']);
    const key = `${recallId}\u0000${String(partIndex)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    parts.push({
      recallId, partIndex, sessionId: text(row, 'session_id'),
      path: text(row, 'source_node_id'), title: text(row, 'title'),
      sha256: text(row, 'source_sha256'),
      byteLength: Number(row['source_byte_length']),
      blobSha256: text(row, 'blob_sha256'),
    });
  }
  return parts;
}

async function indexPart(db: DatabaseSync, store: BlobStore, part: IndexPartRow): Promise<void> {
  const existing = db.prepare('SELECT doc_id FROM archive_docs WHERE recall_id = ? AND part_index = ?')
    .get(part.recallId, part.partIndex);
  if (existing !== undefined) return;
  const spans = db.prepare(`SELECT start_byte AS start_byte, end_byte_exclusive AS end_byte_exclusive
    FROM removed_spans WHERE recall_id = ? AND part_index = ? ORDER BY span_index`)
    .all(part.recallId, part.partIndex).map(raw => {
      const row = asRow(raw, 'removed spans');
      return { startByte: Number(row['start_byte']),
        endByteExclusive: Number(row['end_byte_exclusive']) };
    });
  if (part.byteLength > MAX_TEXT_BYTES) return;
  let text: string;
  if (spans.length > 0) {
    const blob = await store.get(part.blobSha256);
    text = spans.map(span => decodeSlice(blob.slice(span.startByte, span.endByteExclusive)))
      .join('\n');
  } else {
    const blob = await store.get(part.blobSha256);
    text = decodeSlice(blob);
  }
  const doc = db.prepare(`INSERT OR IGNORE INTO archive_docs
    (session_id, recall_id, part_index, path, title, sha256, byte_length, text)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(part.sessionId, part.recallId, part.partIndex,
    part.path, part.title, part.sha256, part.byteLength, text);
  if (Number(doc.changes) === 0) return;
  const docId = Number(doc.lastInsertRowid);
  const counts = termCounts(text);
  const insert = db.prepare('INSERT OR REPLACE INTO archive_terms (doc_id, term, hits) VALUES (?, ?, ?)');
  for (const [term, hits] of counts) insert.run(docId, term, hits);
}

/** Index the archives one committed application added. Idempotent per part. */
export async function indexArchiveApplication(db: DatabaseSync, store: BlobStore,
  intentId: string): Promise<number> {
  const parts = indexPartIds(db, 'ar.intent_id = ?', [intentId]);
  let indexed = 0;
  for (const part of parts) {
    const existing = db.prepare('SELECT doc_id FROM archive_docs WHERE recall_id = ? AND part_index = ?')
      .get(part.recallId, part.partIndex);
    if (existing !== undefined) continue;
    await indexPart(db, store, part);
    indexed += 1;
  }
  return indexed;
}

/** Drop the derived index and rebuild it from every committed archive. */
export async function rebuildArchiveSearchIndex(db: DatabaseSync,
  store: BlobStore, sessionId?: SessionId): Promise<number> {
  if (sessionId === undefined) {
    db.exec('DELETE FROM archive_terms');
    db.exec('DELETE FROM archive_docs');
  } else {
    const docs = db.prepare('SELECT doc_id FROM archive_docs WHERE session_id = ?').all(sessionId);
    const removeTerms = db.prepare('DELETE FROM archive_terms WHERE doc_id = ?');
    const removeDoc = db.prepare('DELETE FROM archive_docs WHERE doc_id = ?');
    for (const raw of docs) {
      const docId = Number(asRow(raw, 'archive docs')['doc_id']);
      removeTerms.run(docId);
      removeDoc.run(docId);
    }
  }
  const where = sessionId === undefined ? '1 = 1' : 'ap.session_id = ?';
  const params = sessionId === undefined ? [] : [sessionId];
  const parts = indexPartIds(db, where, params);
  let indexed = 0;
  for (const part of parts) {
    await indexPart(db, store, part);
    indexed += 1;
  }
  return indexed;
}

/** Search archived (removed) content of one session by terms. */
export function searchArchive(db: DatabaseSync, request: ArchiveSearchQuery):
  readonly ArchiveSearchHit[] {
  const terms = archiveTerms(request.query);
  if (terms.length === 0) return [];
  const limit = request.limit === undefined || !Number.isSafeInteger(request.limit) || request.limit < 1
    ? 8 : Math.min(request.limit, 50);
  const placeholders = terms.map(() => '?').join(', ');
  const rows = db.prepare(`SELECT d.doc_id AS doc_id, d.recall_id AS recall_id,
      d.path AS path, d.title AS title, d.sha256 AS sha256, d.text AS text,
      SUM(t.hits) AS score, COUNT(DISTINCT t.term) AS matched
    FROM archive_docs d JOIN archive_terms t ON t.doc_id = d.doc_id
    WHERE d.session_id = ? AND t.term IN (${placeholders})
    GROUP BY d.doc_id HAVING matched = ? ORDER BY score DESC, d.doc_id ASC LIMIT ?`)
    .all(request.sessionId, ...terms, terms.length, limit);
  return rows.map(raw => {
    const row = asRow(raw, 'archive search');
    const docId = Number(row['doc_id']);
          const recallId = text(row, 'recall_id') as RecallId;
    const spans = db.prepare(`SELECT start_byte, end_byte_exclusive FROM removed_spans
      WHERE recall_id = ? AND part_index = (SELECT part_index FROM archive_docs WHERE doc_id = ?)
      ORDER BY span_index`).all(recallId, docId).map(rawSpan => {
        const span = asRow(rawSpan, 'removed spans');
        return { startByte: Number(span['start_byte']),
          endByteExclusive: Number(span['end_byte_exclusive']) };
      });
    const textBody = text(row, 'text');
    return {
      recallId, nodeId: text(row, 'path'), path: text(row, 'title'),
      sha: text(row, 'sha256'), score: Number(row['score']),
      ranges: spans.length > 0 ? spans
        : [{ startByte: 0, endByteExclusive: new TextEncoder().encode(textBody).length }],
      snippet: snippetOf(textBody, terms),
    };
  });
}

/** Index any committed archive of the session that the derived index lacks. */
export async function ensureArchiveSearchIndex(db: DatabaseSync, store: BlobStore,
  sessionId: SessionId): Promise<number> {
  const rows = db.prepare(`SELECT DISTINCT ar.intent_id AS intent_id
    FROM application_removals ar
    JOIN applications ap ON ap.intent_id = ar.intent_id
    JOIN recall_parts rp ON rp.recall_id = ar.recall_id
    LEFT JOIN archive_docs d ON d.recall_id = rp.recall_id AND d.part_index = rp.part_index
    WHERE ap.session_id = ? AND d.doc_id IS NULL`).all(sessionId);
  let indexed = 0;
  for (const raw of rows) {
    indexed += await indexArchiveApplication(db, store,
      asRow(raw, 'archive intents')['intent_id'] as string);
  }
  return indexed;
}

/** Search every query and merge hits by document, keeping the best score. */
export async function searchArchiveRequest(db: DatabaseSync, store: BlobStore,
  request: ArchiveSearchRequest): Promise<readonly ArchiveSearchHit[]> {
  await ensureArchiveSearchIndex(db, store, request.sessionId);
  const k = request.k === undefined || !Number.isSafeInteger(request.k) || request.k < 1
    ? 8 : Math.min(request.k, 50);
  const best = new Map<string, ArchiveSearchHit>();
  for (const query of request.queries) {
    for (const hit of searchArchive(db, { sessionId: request.sessionId, query, limit: k })) {
      const key = `${hit.recallId}\u0000${hit.path}\u0000${hit.sha}`;
      const found = best.get(key);
      if (found === undefined || hit.score > found.score) best.set(key, hit);
    }
  }
  return [...best.values()].sort((a, b) => b.score - a.score).slice(0, k);
}

function snippetOf(text: string, terms: readonly string[]): string {
  const lower = text.toLowerCase();
  let at = -1;
  for (const term of terms) {
    const found = lower.indexOf(term);
    if (found >= 0 && (at < 0 || found < at)) at = found;
  }
  const from = Math.max(0, at < 0 ? 0 : at - 60);
  const to = Math.min(text.length, (at < 0 ? 0 : at) + 140);
  const body = text.slice(from, to).replace(/\s+/gu, ' ').trim();
  return `${from > 0 ? '…' : ''}${body}${to < text.length ? '…' : ''}`;
}
