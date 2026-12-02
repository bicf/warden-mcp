import assert from 'node:assert/strict';
import { afterEach, describe, test } from 'node:test';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import type { KeychainSdk } from '../sdk/keychainSdk.js';
import { registerTools } from '../tools/registerTools.js';
import { parseCodeModeSetting } from './codeMode.js';

const ENV_KEYS = [
  'KEYCHAIN_CODE_MODE',
  'READONLY',
  'KEYCHAIN_READONLY',
  'NOREVEAL',
  'KEYCHAIN_NOREVEAL',
] as const;
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const items = [
  { id: 'a1', name: 'GitHub', type: 1, login: { username: 'me' } },
  { id: 'b2', name: 'GitLab', type: 1, login: { username: 'me' } },
  { id: 'c3', name: 'Bank', type: 1, login: { username: 'me' } },
];
const passwords: Record<string, string> = {
  a1: 'hunter2',
  b2: 'hunter2',
  c3: 'S3cure!',
};

function fakeSdk(calls: Array<{ method: string; args: unknown[] }>) {
  const sdk = {
    async searchItems(input: unknown) {
      calls.push({ method: 'searchItems', args: [input] });
      return items;
    },
    minimalSummary(item: unknown) {
      const rec = item as { id: string; name: string };
      return { id: rec.id, name: rec.name };
    },
    async getPassword(input: { term: string }, opts: { reveal?: boolean }) {
      calls.push({ method: 'getPassword', args: [input, opts] });
      if (!opts.reveal) return { value: null, revealed: false };
      return { value: passwords[input.term] ?? null, revealed: true };
    },
    async createFolder(input: { name: string }) {
      calls.push({ method: 'createFolder', args: [input] });
      return { id: 'f1', name: input.name };
    },
  };
  return sdk as unknown as KeychainSdk;
}

async function connect(
  env: Partial<Record<(typeof ENV_KEYS)[number], string>>,
) {
  for (const key of ENV_KEYS) delete process.env[key];
  Object.assign(process.env, env);
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const server = new McpServer({ name: 'test', version: '0.0.0' });
  registerTools(server, {
    getSdk: async () => fakeSdk(calls),
    toolPrefix: 'keychain',
    toolSeparator: '_',
  });
  const [serverTransport, clientTransport] =
    InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'code-mode-test', version: '0.0.0' });
  await Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport),
  ]);
  return { client, calls };
}

async function execute(client: Client, code: string) {
  const res = await client.callTool({
    name: 'keychain_execute',
    arguments: { code },
  });
  return {
    res,
    sc: res.structuredContent as {
      ok: boolean;
      result: unknown;
      logs: string[];
      calls: Array<{ tool: string; ok: boolean }>;
      error?: string;
    },
  };
}

const REUSE_CHECK = `async () => {
  const { results } = await vault.search_items({ type: 'login' });
  const byPassword = new Map();
  for (const item of results) {
    const { result } = await vault.get_password({ term: item.id, reveal: true });
    if (!result.revealed) return { error: 'passwords are redacted' };
    const names = byPassword.get(result.value) ?? [];
    names.push(item.name);
    byPassword.set(result.value, names);
  }
  return [...byPassword.values()].filter((names) => names.length > 1);
}`;

describe('parseCodeModeSetting', () => {
  test('maps environment values to off, on and only', () => {
    assert.equal(parseCodeModeSetting(undefined), 'off');
    assert.equal(parseCodeModeSetting('false'), 'off');
    assert.equal(parseCodeModeSetting('TRUE'), 'on');
    assert.equal(parseCodeModeSetting('on'), 'on');
    assert.equal(parseCodeModeSetting(' only '), 'only');
  });
});

describe('Code Mode tools', () => {
  test('is off by default and keeps the classic tool list', async () => {
    const { client } = await connect({});
    const names = (await client.listTools()).tools.map((t) => t.name);
    assert.ok(names.includes('keychain_search_items'));
    assert.ok(!names.includes('keychain_execute'));
    assert.ok(!names.includes('keychain_api'));
    await client.close();
  });

  test('on adds execute and api next to the classic tools', async () => {
    const { client } = await connect({ KEYCHAIN_CODE_MODE: 'on' });
    const names = (await client.listTools()).tools.map((t) => t.name);
    assert.ok(names.includes('keychain_search_items'));
    assert.ok(names.includes('keychain_execute'));
    assert.ok(names.includes('keychain_api'));
    await client.close();
  });

  test('only exposes exactly execute and api', async () => {
    const { client } = await connect({ KEYCHAIN_CODE_MODE: 'only' });
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), [
      'keychain_api',
      'keychain_execute',
    ]);
    const executeTool = tools.find((t) => t.name === 'keychain_execute');
    assert.equal(executeTool?.annotations?.readOnlyHint, false);
    assert.equal(executeTool?.annotations?.destructiveHint, true);
    assert.match(executeTool?.description ?? '', /vault\.search_items\(\)/);
    assert.match(
      executeTool?.description ?? '',
      /vault\.delete_item\(\) \[destructive\]/,
    );
    await client.close();
  });

  test('api returns TypeScript declarations for selected functions', async () => {
    const { client } = await connect({ KEYCHAIN_CODE_MODE: 'only' });
    const res = await client.callTool({
      name: 'keychain_api',
      arguments: { functions: ['get_password', 'nope'] },
    });
    const sc = res.structuredContent as {
      declarations: string;
      functions: string[];
      unknown: string[];
    };
    assert.deepEqual(sc.functions, ['get_password']);
    assert.deepEqual(sc.unknown, ['nope']);
    assert.match(sc.declarations, /get_password\(input: \{/);
    assert.match(sc.declarations, /term: string;/);
    assert.match(sc.declarations, /kind: "password";/);

    const all = await client.callTool({ name: 'keychain_api', arguments: {} });
    const allSc = all.structuredContent as { declarations: string };
    assert.match(allSc.declarations, /^declare const vault: \{/);

    const search = await client.callTool({
      name: 'keychain_api',
      arguments: { search: 'folder' },
    });
    const searchSc = search.structuredContent as { functions: string[] };
    assert.ok(searchSc.functions.includes('create_folder'));
    assert.ok(!searchSc.functions.includes('get_password'));
    await client.close();
  });

  test('chains calls in the sandbox and returns only the conclusion', async () => {
    const { client, calls } = await connect({ KEYCHAIN_CODE_MODE: 'only' });
    const { res, sc } = await execute(client, REUSE_CHECK);
    assert.equal(res.isError, undefined, sc.error);
    assert.deepEqual(sc.result, [['GitHub', 'GitLab']]);
    assert.equal(sc.calls.length, 4);
    // The revealed secrets never reach the model.
    const text = JSON.stringify(res);
    assert.ok(!text.includes('hunter2'));
    assert.ok(!text.includes('S3cure!'));
    assert.equal(
      calls.filter((c) => c.method === 'getPassword').length,
      items.length,
    );
    await client.close();
  });

  test('NOREVEAL still forces redaction for calls made from code', async () => {
    const { client, calls } = await connect({
      KEYCHAIN_CODE_MODE: 'only',
      NOREVEAL: 'true',
    });
    const { sc } = await execute(client, REUSE_CHECK);
    assert.deepEqual(sc.result, { error: 'passwords are redacted' });
    const pw = calls.find((c) => c.method === 'getPassword');
    assert.deepEqual(pw?.args[1], { reveal: false });
    const executeTool = (await client.listTools()).tools.find(
      (t) => t.name === 'keychain_execute',
    );
    assert.match(executeTool?.description ?? '', /NOREVEAL is on/);
    await client.close();
  });

  test('READONLY removes write functions from the sandbox API', async () => {
    const { client, calls } = await connect({
      KEYCHAIN_CODE_MODE: 'only',
      READONLY: 'true',
    });
    const executeTool = (await client.listTools()).tools.find(
      (t) => t.name === 'keychain_execute',
    );
    assert.equal(executeTool?.annotations?.readOnlyHint, true);
    assert.equal(executeTool?.annotations?.destructiveHint, false);
    assert.ok(!executeTool?.description?.includes('vault.create_folder'));

    const { sc } = await execute(
      client,
      `async () => [typeof vault.create_folder, typeof vault.delete_item, typeof vault.search_items]`,
    );
    assert.deepEqual(sc.result, ['undefined', 'undefined', 'function']);
    assert.equal(
      calls.some((c) => c.method === 'createFolder'),
      false,
    );
    await client.close();
  });

  test('write functions use the classic handler when writes are allowed', async () => {
    const { client, calls } = await connect({ KEYCHAIN_CODE_MODE: 'on' });
    const { sc } = await execute(
      client,
      `async () => (await vault.create_folder({ name: 'Work' })).folder`,
    );
    assert.deepEqual(sc.result, { id: 'f1', name: 'Work' });
    assert.deepEqual(calls.at(-1), {
      method: 'createFolder',
      args: [{ name: 'Work' }],
    });
    await client.close();
  });

  test('invalid input becomes a catchable ToolError', async () => {
    const { client, calls } = await connect({ KEYCHAIN_CODE_MODE: 'only' });
    const { sc } = await execute(
      client,
      `async () => {
        try { await vault.get_password({}); }
        catch (e) { return { name: e.name, message: e.message }; }
      }`,
    );
    const result = sc.result as { name: string; message: string };
    assert.equal(result.name, 'ToolError');
    assert.match(result.message, /Invalid input for vault\.get_password/);
    assert.equal(calls.length, 0);
    await client.close();
  });

  test('a failed run is reported as a tool error with logs', async () => {
    const { client } = await connect({ KEYCHAIN_CODE_MODE: 'only' });
    const { res, sc } = await execute(
      client,
      `async () => { console.log('before'); throw new Error('stop here'); }`,
    );
    assert.equal(res.isError, true);
    assert.equal(sc.ok, false);
    assert.equal(sc.error, 'Error: stop here');
    assert.deepEqual(sc.logs, ['before']);
    await client.close();
  });
});
