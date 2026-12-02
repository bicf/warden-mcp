import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

import { createKeychainApp } from '../transports/http.js';

// The first vault call logs in and unlocks bw, which can take up to 2 minutes.
const CALL_TIMEOUT_MS = 180_000;
const SHARED_PASSWORD = `codemode-shared-${Date.now()}-test-only`;

type ExecuteResult = {
  ok: boolean;
  result: unknown;
  logs: string[];
  calls: Array<{ tool: string; ok: boolean }>;
  error?: string;
};

async function execute(client: Client, code: string) {
  const res = await client.callTool(
    { name: 'keychain_execute', arguments: { code } },
    undefined,
    { timeout: CALL_TIMEOUT_MS },
  );
  return { res, sc: res.structuredContent as ExecuteResult };
}

test('code mode e2e: runs a vault script with KEYCHAIN_CODE_MODE=only', {
  timeout: 600_000,
}, async (t) => {
  if (process.env.KEYCHAIN_INTEGRATION_PROFILE === 'auth-smoke') {
    t.skip('Code Mode e2e runs only in the full integration profile');
    return;
  }
  const bwHost = process.env.BW_HOST;
  const bwPassword = process.env.BW_PASSWORD;
  const bwUser = process.env.BW_USER ?? process.env.BW_USERNAME;
  if (!bwHost || !bwPassword || !bwUser) {
    t.skip('Missing BW_HOST, BW_PASSWORD or BW_USER/BW_USERNAME');
    return;
  }

  // registerTools reads the setting for each new MCP session.
  const savedCodeMode = process.env.KEYCHAIN_CODE_MODE;
  process.env.KEYCHAIN_CODE_MODE = 'only';

  const bwHomeRoot = await mkdtemp(join(tmpdir(), 'keychain-mcp-codemode-'));
  const app = createKeychainApp({ bwHomeRoot });
  const httpServer = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => httpServer.once('listening', resolve));
  const addr = httpServer.address();
  if (!addr || typeof addr === 'string') {
    httpServer.close();
    await rm(bwHomeRoot, { recursive: true, force: true });
    throw new Error('Unexpected server address');
  }

  const transport = new StreamableHTTPClientTransport(
    new URL(`http://127.0.0.1:${addr.port}/sse`),
    {
      requestInit: {
        headers: {
          'X-BW-Host': bwHost,
          'X-BW-Password': bwPassword,
          'X-BW-User': bwUser,
        },
      },
    },
  );
  const client = new Client(
    { name: 'keychain-mcp-codemode-e2e', version: '0.0.0' },
    { capabilities: {} },
  );
  const prefix = `keychain-codemode-${Date.now()}`;
  let createdIds: string[] = [];

  try {
    await client.connect(transport);

    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((tool) => tool.name).sort(), [
      'keychain_api',
      'keychain_execute',
    ]);

    const api = await client.callTool({
      name: 'keychain_api',
      arguments: { functions: ['create_login', 'get_password'] },
    });
    assert.match(
      (api.structuredContent as { declarations: string }).declarations,
      /get_password\(input: \{/,
    );

    const status = await execute(client, 'async () => vault.status()');
    assert.equal(status.res.isError, undefined, status.sc.error);

    // Two logins share a password, the third has its own.
    const create = await execute(
      client,
      `async () => {
        const specs = [
          { name: ${JSON.stringify(`${prefix}-a`)}, password: ${JSON.stringify(SHARED_PASSWORD)} },
          { name: ${JSON.stringify(`${prefix}-b`)}, password: ${JSON.stringify(SHARED_PASSWORD)} },
          { name: ${JSON.stringify(`${prefix}-c`)}, password: 'codemode-unique-test-only' },
        ];
        const ids = [];
        for (const spec of specs) {
          const { item } = await vault.create_login({ ...spec, username: 'codemode' });
          ids.push(item.id);
        }
        return ids;
      }`,
    );
    assert.equal(create.res.isError, undefined, create.sc.error);
    createdIds = create.sc.result as string[];
    assert.equal(createdIds.length, 3);

    const reuse = await execute(
      client,
      `async () => {
        const { results } = await vault.search_items({
          text: ${JSON.stringify(prefix)}, type: 'login', limit: 50,
        });
        const byPassword = new Map();
        for (const item of results) {
          const { result } = await vault.get_password({ term: item.id, reveal: true });
          const names = byPassword.get(result.value) ?? [];
          names.push(item.name);
          byPassword.set(result.value, names);
        }
        return [...byPassword.values()]
          .filter((names) => names.length > 1)
          .map((names) => names.sort());
      }`,
    );
    assert.equal(reuse.res.isError, undefined, reuse.sc.error);
    assert.deepEqual(reuse.sc.result, [[`${prefix}-a`, `${prefix}-b`]]);
    assert.equal(reuse.sc.calls.length, 4);
    assert.ok(reuse.sc.calls.every((call) => call.ok));
    // The script read the passwords, but they never reach the client.
    assert.ok(!JSON.stringify(reuse.res).includes(SHARED_PASSWORD));

    const invalid = await execute(
      client,
      `async () => {
        try { await vault.get_password({}); return 'no error'; }
        catch (e) { return e.name; }
      }`,
    );
    assert.equal(invalid.sc.result, 'ToolError');
  } finally {
    if (createdIds.length > 0) {
      await execute(
        client,
        `async () => {
          for (const id of ${JSON.stringify(createdIds)}) {
            await vault.delete_item({ id, permanent: true });
          }
        }`,
      ).catch(() => undefined);
    }
    await transport.terminateSession().catch(() => undefined);
    await transport.close().catch(() => undefined);
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    await rm(bwHomeRoot, { recursive: true, force: true });
    if (savedCodeMode === undefined) delete process.env.KEYCHAIN_CODE_MODE;
    else process.env.KEYCHAIN_CODE_MODE = savedCodeMode;
  }
});
