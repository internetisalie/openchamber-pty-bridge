import { describe, expect, test } from 'bun:test';
import { PtyBridgeController } from '../src/controller.ts';
import type { CapabilityResult, OutputResult, SessionsResult } from '../src/api.ts';
import type { PtySession, SessionsSnapshot } from '../src/model.ts';

type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void };
const deferred = <T>(): Deferred<T> => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
};

const flush = async (): Promise<void> => { await Promise.resolve(); await Promise.resolve(); };

const pty = (id: string, parentSessionId = 'session-1'): PtySession => ({
  id, parentSessionId, title: id, status: 'running', notifyOnExit: false, timedOut: false,
  pid: 1, createdAt: '2026-01-01T00:00:00.000Z', lineCount: 0,
});

const listDelay = 20;
const outputDelay = 5;

const startPolling = async (lists: (SessionsSnapshot | 'auth' | 'unavailable')[]) => {
  type Handle = ReturnType<typeof setTimeout>;
  const pending = new Map<Handle, { delay: number; callback: () => void }>();
  const requests: { id: string; after?: number; reply: Deferred<OutputResult> }[] = [];
  const controller = new PtyBridgeController({
    sessionsPollMs: listDelay,
    outputPollMs: outputDelay,
    timers: {
      setTimeout: (callback, delay) => {
        const handle = {} as Handle;
        pending.set(handle, { delay, callback });
        return handle;
      },
      clearTimeout: (handle) => { pending.delete(handle); },
    },
    api: {
      capability: async (): Promise<CapabilityResult> => ({ kind: 'available', opencodePtyVersion: '0.4.1' }),
      sessions: async (): Promise<SessionsResult> => {
        const next = lists.shift()!;
        return typeof next === 'string' ? { kind: next } : { kind: 'ok', snapshot: next };
      },
      output: (id, after) => {
        const reply = deferred<OutputResult>();
        requests.push({ id, after, reply });
        return reply.promise;
      },
    },
    onChange: () => {},
  });
  const tick = async (delay: number) => {
    for (const [handle, timer] of [...pending]) {
      if (timer.delay === delay && pending.delete(handle)) timer.callback();
    }
    await flush();
  };
  controller.setSession('session-1');
  controller.setVisible(true);
  await flush();
  return { controller, requests, tick };
};

describe('parent session availability', () => {
  const sessions = [pty('pty-1'), pty('pty-2')];
  const unavailable = { revision: 2, sessions: [], unavailable: ['session-10', 'session-1'] };
  const cached: OutputResult = { kind: 'ok', snapshot: { revision: 4, reset: true, data: 'cached' } };

  test('waits for a covering list after output 404 even when revisions fall', async () => {
    const { controller, requests, tick } = await startPolling([
      { revision: 7, sessions }, unavailable, { revision: 2, sessions: [] },
    ]);
    requests[0]!.reply.resolve(cached);
    await flush();
    await tick(outputDelay);
    requests[1]!.reply.resolve({ kind: 'removed' });
    await flush();
    expect(controller.snapshot().selectedOutput?.text).toBe('cached');
    await tick(listDelay);
    expect(controller.snapshot()).toMatchObject({ sessionUnavailable: true, sessions, selectedId: 'pty-1' });
    await tick(listDelay);
    expect(controller.snapshot()).toMatchObject({
      sessionUnavailable: false, sessions: [], selectedId: null, selectedOutput: null,
    });
    controller.dispose();
  });

  test('distinguishes an unavailable first poll from a confirmed empty list', async () => {
    const { controller, requests, tick } = await startPolling([unavailable, { revision: 0, sessions }]);
    expect(controller.snapshot()).toMatchObject({ sessionUnavailable: true, sessions: [] });
    expect(requests).toHaveLength(0);
    await tick(listDelay);
    expect(controller.snapshot()).toMatchObject({ sessionUnavailable: false, sessions });
    controller.dispose();
  });

  for (const recovery of [{}, { unavailable: [] }]) {
    test(`preserves selection and output until unavailable is ${'unavailable' in recovery ? 'empty' : 'absent'}`, async () => {
      const { controller, requests, tick } = await startPolling([
        { revision: 1, sessions }, unavailable, { revision: 3, sessions: [pty('pty-2')], ...recovery },
      ]);
      controller.select('pty-2');
      requests[1]!.reply.resolve(cached);
      await flush();
      await tick(listDelay);
      expect(controller.snapshot()).toMatchObject({
        sessionUnavailable: true, status: 'available', sessions, selectedId: 'pty-2',
        selectedOutput: { revision: 4, text: 'cached' },
      });
      await tick(outputDelay);
      expect(requests).toHaveLength(2);

      await tick(listDelay);
      expect(controller.snapshot()).toMatchObject({ sessionUnavailable: false, sessions: [pty('pty-2')] });
      expect(requests).toHaveLength(3);
      expect(requests[2]).toMatchObject({ id: 'pty-2', after: 4 });
      requests[2]!.reply.resolve({ kind: 'ok', snapshot: { revision: 5, reset: false, data: '!' } });
      await flush();
      expect(controller.snapshot().selectedOutput).toEqual({ revision: 5, text: 'cached!' });
      controller.dispose();
    });
  }

  const lateResults: OutputResult[] = [
    { kind: 'ok', snapshot: { revision: 9, reset: true, data: 'stale' } },
    { kind: 'removed' },
  ];
  for (const result of lateResults) {
    test(`ignores in-flight ${result.kind} output while the parent is unavailable`, async () => {
      const { controller, requests, tick } = await startPolling([{ revision: 1, sessions }, unavailable]);
      requests[0]!.reply.resolve(cached);
      await flush();
      await tick(outputDelay);
      expect(requests[1]).toMatchObject({ id: 'pty-1', after: 4 });
      await tick(listDelay);
      requests[1]!.reply.resolve(result);
      await flush();
      await tick(outputDelay);
      expect(requests).toHaveLength(2);
      expect(controller.snapshot()).toMatchObject({
        sessionUnavailable: true, sessions, selectedId: 'pty-1', selectedOutput: { revision: 4, text: 'cached' },
      });
      controller.select('pty-2');
      expect(requests).toHaveLength(2);
      controller.dispose();
    });
  }

  test('retains cached output across output 503, partial list and whole-list failures', async () => {
    const { controller, requests, tick } = await startPolling([
      { revision: 5, sessions }, unavailable, 'auth', 'unavailable', { revision: 0, sessions },
    ]);
    requests[0]!.reply.resolve(cached);
    await flush();
    await tick(outputDelay);
    requests[1]!.reply.resolve({ kind: 'unavailable' });
    await flush();
    expect(controller.snapshot()).toMatchObject({ outputWarning: 'unavailable', selectedOutput: { text: 'cached' } });
    await tick(listDelay);
    for (const warning of ['auth', 'unavailable']) {
      await tick(listDelay);
      expect(controller.snapshot()).toMatchObject({
        warning, sessionUnavailable: true, sessions, selectedOutput: { text: 'cached' },
      });
      expect(requests).toHaveLength(2);
    }
    await tick(listDelay);
    expect(controller.snapshot()).toMatchObject({ warning: null, sessionUnavailable: false });
    expect(requests[2]).toMatchObject({ id: 'pty-1', after: 4 });
    controller.dispose();
  });

  const checkLateOutput = async (late: OutputResult) => {
    const { controller, requests, tick } = await startPolling([
      { revision: 1, sessions }, unavailable, { revision: 3, sessions },
    ]);
    await tick(listDelay);
    expect(controller.snapshot().sessionUnavailable).toBe(true);
    await tick(listDelay);
    expect(requests).toHaveLength(2);
    requests[1]!.reply.resolve(cached);
    await flush();
    requests[0]!.reply.resolve(late);
    await flush();
    expect(controller.snapshot()).toMatchObject({
      sessionUnavailable: false, sessions, selectedId: 'pty-1', outputWarning: null,
      selectedOutput: { revision: 4, text: 'cached' },
    });
    controller.dispose();
  };

  test('ignores late removal after recovery', () => checkLateOutput({ kind: 'removed' }));
  test('ignores late success after recovery', () => checkLateOutput({
    kind: 'ok', snapshot: { revision: 99, reset: true, data: 'stale' },
  }));

  test('updates for an unrelated unavailable parent and clears unavailable state on session switch', async () => {
    const { controller, requests, tick } = await startPolling([
      { revision: 0, sessions: [] },
      { revision: 1, sessions, unavailable: ['session-10'] },
      unavailable,
      { revision: 3, sessions: [pty('pty-3', 'session-10')] },
    ]);
    await tick(listDelay);
    expect(controller.snapshot()).toMatchObject({ sessionUnavailable: false, sessions, selectedId: 'pty-1' });
    requests[0]!.reply.resolve(cached);
    await flush();
    await tick(listDelay);
    expect(controller.snapshot().sessionUnavailable).toBe(true);
    controller.setSession('session-10');
    expect(controller.snapshot()).toMatchObject({
      sessionUnavailable: false, sessions: [], selectedId: null, selectedOutput: null,
    });
    await flush();
    expect(controller.snapshot().selectedId).toBe('pty-3');
    controller.dispose();
  });
});

describe('poll controller', () => {
  test('polls only while visible and ignores a stale session generation', async () => {
    const first = deferred<CapabilityResult>();
    const second = deferred<CapabilityResult>();
    const capabilities = [first, second];
    let capabilityCalls = 0;
    let sessionCalls = 0;
    const controller = new PtyBridgeController({
      api: {
        capability: () => { capabilityCalls += 1; return capabilities.shift()!.promise; },
        sessions: async (): Promise<SessionsResult> => { sessionCalls += 1; return { kind: 'ok', snapshot: { revision: 0, sessions: [] } }; },
        output: async (): Promise<OutputResult> => ({ kind: 'removed' }),
      },
      onChange: () => {},
    });

    controller.setSession('session-a');
    expect(capabilityCalls).toBe(0);
    controller.setVisible(true);
    expect(capabilityCalls).toBe(1);
    controller.setSession('session-b');
    expect(capabilityCalls).toBe(2);
    first.resolve({ kind: 'available', opencodePtyVersion: '0.4.1' });
    await flush();
    expect(sessionCalls).toBe(0);
    controller.setVisible(false);
    second.resolve({ kind: 'available', opencodePtyVersion: '0.4.1' });
    await flush();
    expect(sessionCalls).toBe(0);
    controller.dispose();
  });

  test('keeps successful state visible after a transient capability reprobe failure', async () => {
    const capabilities: CapabilityResult[] = [
      { kind: 'available', opencodePtyVersion: '0.4.1' },
      { kind: 'unavailable' },
    ];
    const controller = new PtyBridgeController({
      api: {
        capability: async () => capabilities.shift()!,
        sessions: async (): Promise<SessionsResult> => ({
          kind: 'ok',
          snapshot: {
            revision: 1,
            sessions: [{
              id: 'pty-1', parentSessionId: 'session-a', title: 'PTY', status: 'running',
              notifyOnExit: false, timedOut: false, pid: 1,
              createdAt: '2026-01-01T00:00:00.000Z', lineCount: 0,
            }],
          },
        }),
        output: () => new Promise<OutputResult>(() => {}),
      },
      onChange: () => {},
    });

    controller.setSession('session-a');
    controller.setVisible(true);
    await flush();
    expect(controller.snapshot()).toMatchObject({ status: 'available', warning: null, selectedId: 'pty-1' });
    controller.refresh();
    await flush();
    expect(controller.snapshot()).toMatchObject({ status: 'available', warning: 'unavailable', selectedId: 'pty-1' });
    expect(controller.snapshot().sessions).toHaveLength(1);
    controller.dispose();
  });
});
