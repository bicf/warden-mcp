import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { runInSandbox, type SandboxLimits } from './sandbox.js';

const limits: SandboxLimits = {
  timeoutMs: 2_000,
  memoryLimitBytes: 32 * 1024 * 1024,
  maxCalls: 5,
  maxOutputChars: 2_000,
};

const functions = {
  search: async (args: unknown) => {
    const text = (args as { text?: string }).text ?? '';
    return { results: [{ id: '1', name: `${text}-a` }, { id: '2' }] };
  },
  boom: async () => {
    throw new Error('vault is locked');
  },
};

function run(code: string, overrides: Partial<SandboxLimits> = {}) {
  return runInSandbox({
    code,
    globalName: 'vault',
    functions,
    limits: { ...limits, ...overrides },
  });
}

describe('runInSandbox', () => {
  test('runs an async arrow function and returns its value and logs', async () => {
    const res = await run(`async () => {
      const r = await vault.search({ text: 'gh' });
      console.log('found', r.results.length, { first: r.results[0].id });
      return r.results.map((x) => x.name ?? null);
    }`);
    assert.equal(res.ok, true);
    assert.deepEqual(res.result, ['gh-a', null]);
    assert.deepEqual(res.logs, ['found 2 {"first":"1"}']);
    assert.equal(res.calls.length, 1);
    assert.equal(res.calls[0]?.name, 'search');
    assert.equal(res.calls[0]?.ok, true);
  });

  test('accepts a function body and a bare expression', async () => {
    const body = await run(
      `const r = await vault.search({ text: 'x' }); return r.results[0].name;`,
    );
    assert.equal(body.result, 'x-a');
    const expr = await run(`vault.search({ text: 'y' })`);
    assert.deepEqual(expr.result, {
      results: [{ id: '1', name: 'y-a' }, { id: '2' }],
    });
  });

  test('accepts TypeScript annotations', async () => {
    const res = await run(`async () => {
      const r: { results: Array<{ id: string }> } = await vault.search({});
      return r.results.length as number;
    }`);
    assert.equal(res.ok, true, res.error);
    assert.equal(res.result, 2);
  });

  test('runs host calls in parallel with Promise.all', async () => {
    const res = await run(
      `async () => (await Promise.all([1, 2, 3].map((i) => vault.search({ text: String(i) })))).map((r) => r.results[0].name)`,
    );
    assert.deepEqual(res.result, ['1-a', '2-a', '3-a']);
    assert.equal(res.calls.length, 3);
  });

  test('turns host failures into catchable ToolError values', async () => {
    const caught = await run(`async () => {
      try { await vault.boom(); } catch (e) { return [e.name, e.tool, e.message]; }
    }`);
    assert.deepEqual(caught.result, ['ToolError', 'boom', 'vault is locked']);

    const uncaught = await run(`async () => { await vault.boom(); }`);
    assert.equal(uncaught.ok, false);
    assert.equal(uncaught.error, 'ToolError: vault is locked');
    assert.equal(uncaught.calls[0]?.ok, false);
  });

  test('exposes no network, filesystem, process, timers or modules', async () => {
    const res = await run(`async () => [
      typeof fetch, typeof require, typeof process, typeof setTimeout,
      typeof XMLHttpRequest, typeof WebSocket, typeof __hostCall,
    ]`);
    assert.deepEqual(res.result, Array(7).fill('undefined'));

    const imported = await run(`async () => { await import('node:fs'); }`);
    assert.equal(imported.ok, false);
  });

  test('keeps the API object read-only', async () => {
    const res = await run(`async () => {
      'use strict';
      try { vault.search = async () => 'pwned'; } catch (e) { return e.name; }
      return 'assigned';
    }`);
    assert.equal(res.result, 'TypeError');
  });

  test('lets code subclass and rename built-in errors', async () => {
    const res = await run(`async () => {
      class LookupError extends Error {
        constructor(message) { super(message); this.name = 'LookupError'; }
      }
      try { throw new LookupError('missing'); } catch (e) { return e.name; }
    }`);
    assert.equal(res.ok, true, res.error);
    assert.equal(res.result, 'LookupError');
  });

  test('stops CPU loops at the deadline', async () => {
    const res = await run(`async () => { while (true) {} }`, {
      timeoutMs: 200,
    });
    assert.equal(res.ok, false);
    assert.match(res.error ?? '', /Timed out after 200 ms/);
  });

  test('stops code that waits forever', async () => {
    const res = await run(`async () => new Promise(() => {})`, {
      timeoutMs: 200,
    });
    assert.equal(res.ok, false);
    assert.match(res.error ?? '', /Timed out after 200 ms/);
  });

  test('stops at the abort signal', async () => {
    const controller = new AbortController();
    const pending = runInSandbox({
      code: `async () => new Promise(() => {})`,
      globalName: 'vault',
      functions,
      limits,
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 50);
    const res = await pending;
    assert.equal(res.ok, false);
    assert.equal(res.error, 'Aborted by the client.');
  });

  test('enforces the memory limit and the stack limit', async () => {
    const mem = await run(
      `async () => { const a = []; while (true) a.push(new Array(100000).fill(1)); }`,
      { timeoutMs: 10_000 },
    );
    assert.equal(mem.ok, false);
    assert.match(mem.error ?? '', /out of memory/);

    const stack = await run(`async () => { const f = (n) => f(n + 1); f(0); }`);
    assert.equal(stack.ok, false);
    assert.match(stack.error ?? '', /stack overflow/);

    // A failed run must not affect the next one.
    const after = await run(`async () => 1 + 1`);
    assert.equal(after.result, 2);
  });

  test('enforces the call limit', async () => {
    const res = await run(
      `async () => { for (let i = 0; i < 10; i++) await vault.search({}); }`,
    );
    assert.equal(res.ok, false);
    assert.match(res.error ?? '', /Call limit reached \(5 calls per run\)/);
    assert.equal(res.calls.length, 5);
  });

  test('truncates large results and logs', async () => {
    const res = await run(`async () => {
      for (let i = 0; i < 100; i++) console.log('x'.repeat(100));
      return 'y'.repeat(5000);
    }`);
    assert.equal(res.ok, true);
    assert.equal(res.resultTruncated, true);
    assert.equal(typeof res.result, 'string');
    assert.equal((res.result as string).length, 2_000);
    assert.equal(res.logsTruncated, true);
    assert.ok(res.logs.join('').length <= 2_000);
  });

  test('reports syntax errors without running anything', async () => {
    const res = await run(`async () => { return ( }`);
    assert.equal(res.ok, false);
    assert.match(res.error ?? '', /^SyntaxError/);
    assert.equal(res.calls.length, 0);
  });

  test('reports values that cannot be serialized', async () => {
    const res = await run(
      `async () => { const a = {}; a.self = a; return a; }`,
    );
    assert.equal(res.ok, false);
    assert.match(res.error ?? '', /not JSON-serializable/);
  });
});
