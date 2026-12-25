import assert from 'node:assert/strict';
import { runSuite, test } from './support/cases.mjs';
import type { DshMountContext, DshMountEvent, DshMountSession } from '../src/plugin.js';
import { createRacoonsMount, createRacoonsPlugin, resolvePluginConfig, resolveStorage } from '../src/plugin.js';
import type { DshHistorySearchOutput } from '../src/tools.js';

const BODY = 'alpha line\nbeta line\ngamma line\n';
const BAR = 8;

interface FakeSession extends DshMountSession {
  readonly log: DshMountEvent[];
  on(listener: (session: FakeSession, event: DshMountEvent) => void): () => void;
}

function estimateMessage(message: unknown): number {
  return Math.ceil(JSON.stringify(message).length / 4);
}

function fakeSession(id: string): FakeSession {
  const log: DshMountEvent[] = [];
  const surfaceNodes: number[] = [];
  const listeners = new Set<(session: FakeSession, event: DshMountEvent) => void>();
  const session = {
    id,
    get seq() { return log.length; },
    get surface() { return { nodes: surfaceNodes, contentGeneration: log.length }; },
    get log() { return log; },
    eventAt: (seq: number) => log[seq],
    deriveEventMessage(event: DshMountEvent): unknown {
      const data = event.data as Record<string, unknown> | undefined;
      if (data === undefined) return null;
      switch (event.type) {
        case 'user/message': return data;
        case 'system/message':
        case 'developer/message':
        case 'assistant/message': {
          const message = data['message'] as { readonly content?: readonly unknown[] } | undefined;
          return message === undefined || (message.content?.length ?? 0) === 0 ? null : message;
        }
        case 'tool/result': return data['message'] ?? null;
        default: return null;
      }
    },
    append(type: string, data: unknown, options: Record<string, unknown> = {}) {
      const seq = log.length;
      const surfaceOp = options['surfaceOp'];
      if (surfaceOp === 'append') surfaceNodes.push(seq);
      else if (surfaceOp !== undefined) {
        const op = surfaceOp as { startSeq: number; endSeq: number };
        const start = surfaceNodes.indexOf(op.startSeq);
        const end = surfaceNodes.indexOf(op.endSeq);
        if (start < 0 || end < 0) throw new Error('surface replace out of surface');
        surfaceNodes.splice(start, end - start + 1, seq);
      }
      const sourceEventSeqs = options['sourceEventSeqs'];
      const event: DshMountEvent = Object.freeze({
        type, seq, data: Object.freeze(structuredClone(data)),
        ...surfaceOp === undefined ? {} : { surfaceOp },
        ...sourceEventSeqs === undefined
          ? {} : { sourceEventSeqs: Object.freeze([...(sourceEventSeqs as number[])]) },
      });
      log.push(event);
      for (const listener of listeners) listener(session, event);
      return event;
    },
    on(listener: (session: FakeSession, event: DshMountEvent) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return session;
}

function readStep(session: FakeSession, turn: number): void {
  session.append('turn/start', { turn });
  session.append('step/start', { turn, step: 1 });
  session.append('user/message', {
    content: [{ type: 'text', text: `task ${String(turn)}` }],
    source: { kind: 'user' }, role: 'user', id: `user-${String(turn)}`,
  }, { surfaceOp: 'append' });
  const input = { file_path: 'notes.txt' };
  const callSeq = session.append('tool/call', { turn, step: 1,
    callId: `r-${String(turn)}`, name: 'read', arguments: JSON.stringify(input) }).seq;
  session.append('assistant/message', { turn, step: 1,
    message: { role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' },
      content: [{ type: 'tool-call', id: `r-${String(turn)}`, name: 'read',
        arguments: JSON.stringify(input) }], id: `asst-${String(turn)}` } },
  { surfaceOp: 'append' });
  session.append('tool/result', { turn, step: 1,
    message: { role: 'tool', source: { kind: 'tool', callId: `r-${String(turn)}` },
      toolCallId: `r-${String(turn)}`, content: [{ type: 'text', text: BODY }],
      isError: false, id: `result-${String(turn)}` },
    meta: { path: 'notes.txt', offset: 1, totalLines: 3,
      lines: [{ number: 1, text: 'alpha line' }, { number: 2, text: 'beta line' },
        { number: 3, text: 'gamma line' }] } },
  { surfaceOp: 'append', sourceEventSeqs: [callSeq] });
  session.append('step/end', { turn, step: 1 });
}

interface RegisteredTool {
  readonly name: string;
  execute(args: unknown, context?: unknown): Promise<unknown>;
}

function toolHost(): { readonly tools: Map<string, RegisteredTool>;
  register(tool: unknown): () => void } {
  const tools = new Map<string, RegisteredTool>();
  return { tools, register(tool: unknown): () => void {
    const named = tool as RegisteredTool;
    tools.set(named.name, named);
    return () => { tools.delete(named.name); };
  } };
}

function tool(host: { readonly tools: Map<string, RegisteredTool> }, name: string): RegisteredTool {
  const found = host.tools.get(name);
  assert.ok(found !== undefined, `${name} is registered`);
  return found;
}

async function mounted(options: {
  readonly session: FakeSession;
  readonly host: ReturnType<typeof toolHost>;
  readonly journal: { kind: string; [field: string]: unknown }[];
}): Promise<{ boundary(turn: number): Promise<void>; dispose(): Promise<void> }> {
  const listeners = new Map<string, (...args: never[]) => unknown>();
  const cleanups: (() => unknown)[] = [];
  const plugin = createRacoonsPlugin({ journal: record => options.journal.push(record),
    estimateMessage, storage: { databasePath: ':memory:' }, config: { barBytes: BAR } });
  await plugin.apply({
    logger: { warn: () => {} },
    tools: options.host as never,
    on: (event, listener) => { listeners.set(event, listener); return () => listeners.delete(event); },
    effect: (register) => { const fn = register(); if (typeof fn === 'function') cleanups.push(fn); },
  } as DshMountContext, {});
  options.session.on((session, event) => {
    const listener = listeners.get('session/event');
    if (listener !== undefined) (listener as (s: FakeSession, e: DshMountEvent) => void)(session, event);
  });
  const preStep = listeners.get('agent/pre-step') as
    (payload: unknown, next: () => unknown) => Promise<unknown>;
  return {
    boundary: async turn => {
      await preStep({ agent: { session: options.session }, messages: [], turn, step: 1, signal: {} },
        async () => ({ kind: 'enter', messages: [] }));
    },
    dispose: async () => { for (const fn of cleanups) await fn(); },
  };
}

function readBasics() {
  const journal: { kind: string; [field: string]: unknown }[] = [];
  const host = toolHost();
  const session = fakeSession('session-archive');
  const mount = createRacoonsMount({ config: resolvePluginConfig({ barBytes: BAR }),
    storage: resolveStorage(undefined), journal: record => journal.push(record),
    estimateMessage });
  void mount;
  return { journal, host, session };
}

async function archivedSession(): Promise<{ host: ReturnType<typeof toolHost>;
  session: FakeSession; journal: { kind: string; [field: string]: unknown }[];
  dispose(): Promise<void> }> {
  const { journal, host, session } = readBasics();
  const wired = await mounted({ session, host, journal });
  readStep(session, 1);
  session.append('turn/end', { turn: 1 });
  await wired.boundary(1);
  const answer = await tool(host, 'better_compaction_forget').execute({ path: 'notes.txt' });
  assert.deepEqual(answer, { status: 'scheduled', path: 'notes.txt', ranges: [] });
  await wired.boundary(2);
  return { host, session, journal, dispose: wired.dispose };
}

test('history_search finds removed words and points at the recall id', async () => {
  const archived = await archivedSession();
  try {
    const output = await tool(archived.host, 'history_search')
      .execute({ queries: ['beta'], k: 5 }, { sessionId: archived.session.id }) as DshHistorySearchOutput;
    assert.deepEqual(output.queries, ['beta']);
    assert.ok(output.hits.length >= 1, `hits: ${JSON.stringify(output)}`);
    const hit = output.hits[0];
    assert.ok(hit !== undefined);
    assert.match(hit.recallId, /^recall:sha256:[0-9a-f]{64}$/u, 'search: the hit names a recall id');
    assert.match(hit.path, /notes\.txt$/u, `search: the archive title names the path: ${JSON.stringify(hit)}`);
    assert.match(hit.sha, /^[0-9a-f]{64}$/u, 'search: the hit carries the source digest');
    assert.ok(hit.ranges.length >= 1, 'search: the hit names the removed byte ranges');
    assert.equal(hit.ranges[0]?.startByte, 0);
    assert.ok((hit.ranges[0]?.endByteExclusive ?? 0) > 0);
    assert.ok(hit.snippet.includes('beta'), `search: snippet names the term: ${hit.snippet}`);
    const miss = await tool(archived.host, 'history_search')
      .execute({ queries: ['omega'], k: 5 }, { sessionId: archived.session.id }) as DshHistorySearchOutput;
    assert.equal(miss.hits.length, 0, 'search: a word that was never removed finds nothing');
    const whole = await tool(archived.host, 'history_search')
      .execute({ queries: ['alpha'], k: 5 }, { sessionId: archived.session.id }) as DshHistorySearchOutput;
    assert.equal(whole.hits[0]?.recallId, hit.recallId, 'search: another removed word names the same recall');
  } finally { await archived.dispose(); }
});

test('history_search refuses a malformed call', async () => {
  const host = toolHost();
  const session = fakeSession('session-archive-bad');
  const journal: { kind: string; [field: string]: unknown }[] = [];
  const wired = await mounted({ session, host, journal });
  try {
    const search = tool(host, 'history_search');
    await assert.rejects(async () => search.execute({}), /history_search expects/u);
    await assert.rejects(async () => search.execute({ queries: [] }), /history_search expects/u);
    await assert.rejects(async () => search.execute({ queries: ['  '] }), /history_search expects/u);
  } finally { await wired.dispose(); }
});

runSuite('test/archive-search.test.ts');
