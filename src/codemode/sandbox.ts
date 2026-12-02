// src/codemode/sandbox.ts
//
// Runs model-written JavaScript inside a QuickJS (WebAssembly) isolate.
// The isolate has no filesystem, network, process, timers or module loader.
// The only way out is the host bridge: one async function per registered
// vault operation, plus console output. Values cross the boundary as JSON.

import * as nodeModule from 'node:module';
import {
  newQuickJSWASMModuleFromVariant,
  type QuickJSContext,
  type QuickJSDeferredPromise,
  type QuickJSHandle,
  type QuickJSWASMModule,
  shouldInterruptAfterDeadline,
} from 'quickjs-emscripten-core';

export type SandboxHostFunction = (args: unknown) => Promise<unknown>;

export interface SandboxLimits {
  /** Wall-clock budget for the whole run, including host calls. */
  timeoutMs: number;
  /** QuickJS heap limit in bytes. */
  memoryLimitBytes: number;
  /** Maximum number of host function calls in one run. */
  maxCalls: number;
  /** Maximum characters kept for console output and for the result. */
  maxOutputChars: number;
}

export interface SandboxCallRecord {
  name: string;
  ok: boolean;
  ms: number;
}

export interface SandboxRunResult {
  ok: boolean;
  /** JSON-compatible value returned by the code (undefined becomes null). */
  result: unknown;
  /** True when the result was larger than maxOutputChars. */
  resultTruncated: boolean;
  logs: string[];
  logsTruncated: boolean;
  calls: SandboxCallRecord[];
  error?: string;
  durationMs: number;
}

export interface SandboxRunOptions {
  code: string;
  /** Global object name exposed to the code, e.g. `vault`. */
  globalName: string;
  functions: Record<string, SandboxHostFunction>;
  limits: SandboxLimits;
  signal?: AbortSignal;
}

/**
 * Every run gets its own WebAssembly instance (about 5 ms). A crash, abort
 * or leak inside one run can never poison the heap of another run, and the
 * linear memory is released with the instance.
 */
function loadQuickJs(): Promise<QuickJSWASMModule> {
  return newQuickJSWASMModuleFromVariant(
    import('@jitl/quickjs-wasmfile-release-sync'),
  );
}

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

type StripTypes = (code: string, options?: { mode?: 'strip' }) => string;

/** Node >= 22.13 can erase TypeScript annotations without a compiler. */
function stripTypeScript(code: string): string | undefined {
  const strip = (nodeModule as { stripTypeScriptTypes?: StripTypes })
    .stripTypeScriptTypes;
  if (typeof strip !== 'function') return undefined;
  try {
    const stripped = strip(code, { mode: 'strip' });
    return stripped === code ? undefined : stripped;
  } catch {
    return undefined;
  }
}

/**
 * Accepts the shapes models write most often:
 * 1. an (async) function expression, which is called with no arguments;
 * 2. a plain expression, whose (awaited) value is the result;
 * 3. a function body with statements and an optional `return`.
 */
function wrapperCandidates(code: string): string[] {
  const asExpression = [
    '(async () => {',
    'const __entry = (',
    code,
    ');',
    "return typeof __entry === 'function' ? await __entry() : await __entry;",
    '})()',
  ].join('\n');
  const asBody = ['(async () => {', code, '})()'].join('\n');
  return [asExpression, asBody];
}

function buildPrelude(globalName: string, names: string[]): string {
  return `
(() => {
  const hostCall = globalThis.__hostCall;
  const hostLog = globalThis.__hostLog;
  delete globalThis.__hostCall;
  delete globalThis.__hostLog;
  const stringify = JSON.stringify;
  const parse = JSON.parse;
  const format = (v) => {
    if (typeof v === 'string') return v;
    if (v instanceof Error) return v.name + ': ' + v.message;
    if (v === undefined) return 'undefined';
    try { return stringify(v); } catch { return String(v); }
  };
  const log = (level) => (...args) => hostLog(level, args.map(format).join(' '));
  globalThis.console = Object.freeze({
    log: log('log'), info: log('info'), warn: log('warn'),
    error: log('error'), debug: log('debug'),
  });
  const api = {};
  for (const name of ${JSON.stringify(names)}) {
    api[name] = async (args) => {
      if (args === undefined) args = {};
      const raw = await hostCall(name, stringify(args));
      const reply = parse(raw);
      if (!reply.ok) {
        const err = new Error(reply.error);
        Object.defineProperty(err, 'name', { value: 'ToolError' });
        Object.defineProperty(err, 'tool', { value: name, enumerable: true });
        throw err;
      }
      return reply.value;
    };
  }
  Object.defineProperty(globalThis, ${JSON.stringify(globalName)}, {
    value: Object.freeze(api), writable: false, configurable: false,
  });
  globalThis.__serialize = (v) => {
    const s = stringify(v === undefined ? null : v);
    return s === undefined ? 'null' : s;
  };
})();
`;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function dumpError(context: QuickJSContext, handle: QuickJSHandle): string {
  const dumped = context.dump(handle) as unknown;
  if (dumped && typeof dumped === 'object') {
    const rec = dumped as Record<string, unknown>;
    const name = typeof rec.name === 'string' ? rec.name : 'Error';
    const message =
      typeof rec.message === 'string' ? rec.message : JSON.stringify(rec);
    return `${name}: ${message}`;
  }
  return String(dumped);
}

export async function runInSandbox(
  opts: SandboxRunOptions,
): Promise<SandboxRunResult> {
  if (!IDENTIFIER.test(opts.globalName)) {
    throw new Error(`Invalid sandbox global name: ${opts.globalName}`);
  }
  const names = Object.keys(opts.functions).filter((n) => IDENTIFIER.test(n));
  const started = Date.now();
  const deadline = started + opts.limits.timeoutMs;
  const logs: string[] = [];
  let logChars = 0;
  let logsTruncated = false;
  const calls: SandboxCallRecord[] = [];
  const pending = new Set<QuickJSDeferredPromise>();

  const quickJs = await loadQuickJs();
  const runtime = quickJs.newRuntime();
  runtime.setMemoryLimit(opts.limits.memoryLimitBytes);
  // Stay well below the host (Node) stack so deep recursion fails inside
  // QuickJS with a catchable InternalError instead of a host RangeError.
  runtime.setMaxStackSize(256 * 1024);
  runtime.setInterruptHandler(shouldInterruptAfterDeadline(deadline));
  const context = runtime.newContext();
  let alive = true;

  const finish = (
    ok: boolean,
    result: unknown,
    extra: { resultTruncated?: boolean; error?: string } = {},
  ): SandboxRunResult => ({
    ok,
    result,
    resultTruncated: extra.resultTruncated ?? false,
    ...(extra.error !== undefined ? { error: extra.error } : {}),
    logs,
    logsTruncated,
    calls,
    durationMs: Date.now() - started,
  });

  const drainJobs = () => {
    if (!alive) return;
    const res = runtime.executePendingJobs();
    if (res.error) res.error.dispose();
  };

  const hostLog = context.newFunction('__hostLog', (levelH, textH) => {
    if (logsTruncated) return;
    const level = context.getString(levelH);
    const text = context.getString(textH);
    const line = level === 'log' ? text : `[${level}] ${text}`;
    if (logChars + line.length > opts.limits.maxOutputChars) {
      const room = Math.max(0, opts.limits.maxOutputChars - logChars);
      if (room > 0) logs.push(line.slice(0, room));
      logsTruncated = true;
      return;
    }
    logChars += line.length;
    logs.push(line);
  });

  const hostCall = context.newFunction('__hostCall', (nameH, argsH) => {
    const name = context.getString(nameH);
    const argsJson = context.getString(argsH);
    const deferred = context.newPromise();
    pending.add(deferred);

    const settle = (reply: {
      ok: boolean;
      value?: unknown;
      error?: string;
    }) => {
      if (!pending.delete(deferred) || !alive) return;
      let json: string;
      try {
        json = JSON.stringify(reply) ?? '{"ok":true,"value":null}';
      } catch (error) {
        json = JSON.stringify({ ok: false, error: errorMessage(error) });
      }
      const value = context.newString(json);
      deferred.resolve(value);
      value.dispose();
      deferred.dispose();
      drainJobs();
    };

    const fn = Object.hasOwn(opts.functions, name)
      ? opts.functions[name]
      : undefined;
    if (!fn || calls.length >= opts.limits.maxCalls) {
      const error = fn
        ? `Call limit reached (${opts.limits.maxCalls} calls per run).`
        : `Unknown function: ${name}`;
      queueMicrotask(() => settle({ ok: false, error }));
      return deferred.handle;
    }

    const record: SandboxCallRecord = { name, ok: false, ms: 0 };
    calls.push(record);
    const callStarted = Date.now();
    let args: unknown;
    try {
      args = JSON.parse(argsJson);
    } catch {
      args = {};
    }
    Promise.resolve()
      .then(() => fn(args))
      .then(
        (value) => {
          record.ok = true;
          record.ms = Date.now() - callStarted;
          settle({ ok: true, value: value ?? null });
        },
        (error: unknown) => {
          record.ms = Date.now() - callStarted;
          settle({ ok: false, error: errorMessage(error) });
        },
      );
    return deferred.handle;
  });

  context.setProp(context.global, '__hostLog', hostLog);
  context.setProp(context.global, '__hostCall', hostCall);
  hostLog.dispose();
  hostCall.dispose();

  const cleanup = () => {
    if (!alive) return;
    alive = false;
    for (const deferred of pending) {
      try {
        deferred.dispose();
      } catch {
        // The context is going away; nothing else can observe this promise.
      }
    }
    pending.clear();
    try {
      context.dispose();
      runtime.dispose();
    } catch {
      // Release builds free the whole heap with the runtime; ignore leaks.
    }
  };

  const evalOrThrow = (source: string, filename: string) => {
    const res = context.evalCode(source, filename);
    if (res.error) {
      const message = dumpError(context, res.error);
      res.error.dispose();
      throw new Error(`Sandbox setup failed (${filename}): ${message}`);
    }
    res.value.dispose();
  };

  try {
    evalOrThrow(buildPrelude(opts.globalName, names), 'prelude.js');

    // Plain JavaScript first; TypeScript stripping only after a SyntaxError.
    const sources: Array<() => string | undefined> = [
      () => opts.code,
      () => stripTypeScript(opts.code),
    ];

    let promiseHandle: QuickJSHandle | undefined;
    let lastSyntaxError = 'SyntaxError: could not parse code';
    outer: for (const nextSource of sources) {
      const source = nextSource();
      if (source === undefined) continue;
      for (const wrapped of wrapperCandidates(source)) {
        const evaluated = context.evalCode(wrapped, 'code.js');
        if (evaluated.error) {
          const message = dumpError(context, evaluated.error);
          evaluated.error.dispose();
          if (message.startsWith('SyntaxError')) {
            lastSyntaxError = message;
            continue;
          }
          return finish(false, null, { error: message });
        }
        promiseHandle = evaluated.value;
        break outer;
      }
    }
    if (!promiseHandle) {
      return finish(false, null, { error: lastSyntaxError });
    }

    const settledInVm = context.resolvePromise(promiseHandle);
    promiseHandle.dispose();
    drainJobs();

    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    const stop = new Promise<{ stopped: string }>((resolve) => {
      timer = setTimeout(
        () =>
          resolve({ stopped: `Timed out after ${opts.limits.timeoutMs} ms.` }),
        Math.max(0, deadline - Date.now()),
      );
      onAbort = () => resolve({ stopped: 'Aborted by the client.' });
      if (opts.signal?.aborted) onAbort();
      opts.signal?.addEventListener('abort', onAbort, { once: true });
    });

    const outcome = await Promise.race([settledInVm, stop]);
    if (timer) clearTimeout(timer);
    if (onAbort) opts.signal?.removeEventListener('abort', onAbort);

    if ('stopped' in outcome) {
      return finish(false, null, { error: outcome.stopped });
    }
    if (outcome.error) {
      const message = dumpError(context, outcome.error);
      outcome.error.dispose();
      const error = message.includes('interrupted')
        ? `Timed out after ${opts.limits.timeoutMs} ms.`
        : message;
      return finish(false, null, { error });
    }

    // JSON round trip inside the VM: the host only ever parses plain data.
    const valueHandle = outcome.value;
    const serializer = context.getProp(context.global, '__serialize');
    const serialized = context.callFunction(
      serializer,
      context.undefined,
      valueHandle,
    );
    serializer.dispose();
    valueHandle.dispose();
    if (serialized.error) {
      const message = dumpError(context, serialized.error);
      serialized.error.dispose();
      return finish(false, null, {
        error: `Result is not JSON-serializable: ${message}`,
      });
    }
    const json = context.getString(serialized.value);
    serialized.value.dispose();

    if (json.length > opts.limits.maxOutputChars) {
      return finish(true, json.slice(0, opts.limits.maxOutputChars), {
        resultTruncated: true,
      });
    }
    return finish(true, JSON.parse(json) as unknown);
  } finally {
    cleanup();
  }
}
