import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import type {
  HandsToolCall,
  HandsToolResult,
  PermissionDecision,
  PermissionRequestPayload,
  WorkspaceBundle,
} from '@muse-hands/shared';
import type {
  ApplyPatchResult,
  HandsRuntime,
  HandsRuntimeOptions,
  PullBundleOptions,
  ToolDescriptor,
} from '@muse-hands/hands-runtime';
import { HttpPermissionBrokerClient } from './permission-broker.js';
import { createHandsMcpServer } from './server.js';

function createMockRuntime(
  options: HandsRuntimeOptions,
  hooks: {
    executedCalls?: Array<{ workspaceRoot: string; call: HandsToolCall }>;
    pullCalls?: PullBundleOptions[];
    patchCalls?: string[];
  } = {},
): HandsRuntime {
  const tools: ToolDescriptor[] = [
    {
      name: 'fs_read',
      mutating: false,
      description: 'Read a file inside workspaceRoot',
      inputSchema: {
        type: 'object',
        properties: { path: { type: 'string' } },
        required: ['path'],
      },
    },
    {
      name: 'fs_write',
      mutating: true,
      description: 'Write a file inside workspaceRoot',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          content: { type: 'string' },
        },
        required: ['path', 'content'],
      },
    },
  ];

  return {
    workspaceRoot: options.workspaceRoot,
    policy: options.policy ?? 'strict',
    listTools: () => tools,
    async execute(call: HandsToolCall): Promise<HandsToolResult> {
      hooks.executedCalls?.push({ workspaceRoot: options.workspaceRoot, call });
      if (call.tool === 'fs_read') {
        const filePath = String(call.args.path ?? '');
        return {
          id: call.id,
          tool: call.tool,
          status: 'ok',
          output: `1 | content of ${filePath} in ${options.workspaceRoot}`,
        };
      }
      if (call.tool === 'fs_write') {
        const filePath = String(call.args.path ?? '');
        const unifiedDiff = `--- a/${filePath}\n+++ b/${filePath}\n@@ -0,0 +1 @@\n+${String(call.args.content ?? '')}`;
        if (options.onRequestPermission) {
          const decision = await options.onRequestPermission({
            call,
            summary: `Write ${filePath}`,
            unifiedDiff,
          });
          if (decision === 'deny') {
            return {
              id: call.id,
              tool: call.tool,
              status: 'denied',
              output: `Denied by user: fs_write ${filePath}`,
              unifiedDiff,
            };
          }
        }
        return {
          id: call.id,
          tool: call.tool,
          status: 'ok',
          output: `Wrote ${filePath}`,
          unifiedDiff,
        };
      }
      return {
        id: call.id,
        tool: call.tool,
        status: 'error',
        output: `Unknown tool ${call.tool}`,
      };
    },
    async pullWorkspaceBundle(bundleOpts?: PullBundleOptions): Promise<WorkspaceBundle> {
      hooks.pullCalls?.push(bundleOpts ?? {});
      return {
        workspaceRootName: 'mock-repo',
        gitBranch: 'main',
        gitHead: 'abc1234',
        createdAt: '2026-12-20T00:00:00.000Z',
        fileCount: 1,
        totalBytes: 12,
        skippedFiles: ['.env'],
        files: [
          {
            path: 'README.md',
            encoding: 'utf8',
            content: '# Mock Repo\n',
            sizeBytes: 12,
          },
        ],
      };
    },
    async pushWorkspacePatch(unifiedDiff: string): Promise<ApplyPatchResult> {
      hooks.patchCalls?.push(unifiedDiff);
      if (options.onRequestPermission) {
        const decision = await options.onRequestPermission({
          call: { id: 'patch_1', tool: 'workspace_push_patch', args: { unified_diff: unifiedDiff } },
          summary: 'Apply unified patch to workspace',
          unifiedDiff,
        });
        if (decision === 'deny') {
          return {
            applied: false,
            denied: true,
            filesTouched: [],
            summary: 'Patch denied by T3 Code user',
            unifiedDiff,
          };
        }
      }
      return {
        applied: true,
        filesTouched: ['README.md'],
        summary: 'Applied patch to 1 file',
        unifiedDiff,
      };
    },
  };
}

async function startMockBroker(
  handler: (payload: PermissionRequestPayload) => PermissionDecision,
): Promise<{
  url: string;
  received: PermissionRequestPayload[];
  close: () => Promise<void>;
}> {
  const received: PermissionRequestPayload[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const payload = JSON.parse(Buffer.concat(chunks).toString('utf8')) as PermissionRequestPayload;
      received.push(payload);
      const decision = handler(payload);
      const body = JSON.stringify({ decision });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(body);
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/permission`,
    received,
    close: () => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  };
}

test('hands-mcp enforces Bearer token auth on /mcp and /admin/workspace while allowing /health', async () => {
  const server = createHandsMcpServer({
    port: 0,
    workspaceRoot: 'B:/mock/repo-a',
    authToken: 'secret-token-123',
    runtimeFactory: (opts) => createMockRuntime(opts),
  });
  const info = await server.start();

  try {
    const healthRes = await fetch(`${info.url}/health`);
    assert.equal(healthRes.status, 200);
    const health = (await healthRes.json()) as Record<string, unknown>;
    assert.equal(health.ok, true);
    assert.equal(health.authRequired, true);

    const noAuthMcp = await fetch(info.mcpUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    assert.equal(noAuthMcp.status, 401);
    assert.match(noAuthMcp.headers.get('www-authenticate') ?? '', /Bearer/i);

    const badAuthMcp = await fetch(info.mcpUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer wrong-token',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    assert.equal(badAuthMcp.status, 401);

    const noAuthAdmin = await fetch(`${info.url}/admin/workspace`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspaceRoot: 'B:/mock/repo-b' }),
    });
    assert.equal(noAuthAdmin.status, 401);

    const okMcp = await fetch(info.mcpUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer secret-token-123',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    assert.equal(okMcp.status, 200);
    const pingJson = (await okMcp.json()) as { result: Record<string, unknown> };
    assert.deepEqual(pingJson.result, {});
  } finally {
    await server.close();
  }
});

test('hands-mcp handles initialize, notifications/initialized, tools/list, tools/call (JSON & SSE)', async () => {
  const executedCalls: Array<{ workspaceRoot: string; call: HandsToolCall }> = [];
  const pullCalls: PullBundleOptions[] = [];
  const patchCalls: string[] = [];

  const server = createHandsMcpServer({
    port: 0,
    workspaceRoot: 'B:/mock/repo',
    policy: 'workspace-write',
    runtimeFactory: (opts) => createMockRuntime(opts, { executedCalls, pullCalls, patchCalls }),
  });
  const info = await server.start();

  try {
    // initialize
    const initRes = await fetch(info.mcpUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', clientInfo: { name: 'test', version: '1.0' } },
      }),
    });
    assert.equal(initRes.status, 200);
    assert.ok(initRes.headers.get('mcp-session-id'));
    const initBody = (await initRes.json()) as {
      result: { protocolVersion: string; serverInfo: { name: string } };
    };
    assert.equal(initBody.result.protocolVersion, '2025-03-26');
    assert.equal(initBody.result.serverInfo.name, 'muse-hands-mcp');

    // notification -> 202
    const notifRes = await fetch(info.mcpUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });
    assert.equal(notifRes.status, 202);

    // tools/list includes runtime tools + VM bridge tools
    const listRes = await fetch(info.mcpUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    });
    const listBody = (await listRes.json()) as {
      result: { tools: Array<{ name: string }> };
    };
    const names = listBody.result.tools.map((t) => t.name);
    assert.ok(names.includes('fs_read'));
    assert.ok(names.includes('fs_write'));
    assert.ok(names.includes('workspace_pull_bundle'));
    assert.ok(names.includes('workspace_push_patch'));

    // tools/call fs_read over SSE
    const readRes = await fetch(info.mcpUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'fs_read', arguments: { path: 'src/index.ts' } },
      }),
    });
    assert.equal(readRes.status, 200);
    assert.match(readRes.headers.get('content-type') ?? '', /text\/event-stream/);
    const sseText = await readRes.text();
    assert.match(sseText, /^event: message\ndata: /);
    const dataLine = sseText
      .split('\n')
      .find((line) => line.startsWith('data: '));
    assert.ok(dataLine);
    const readJson = JSON.parse(dataLine.slice(6)) as {
      result: { content: Array<{ text: string }>; isError: boolean };
    };
    assert.equal(readJson.result.isError, false);
    assert.match(readJson.result.content[0].text, /content of src\/index\.ts/);
    assert.equal(executedCalls.length, 1);

    // tools/call workspace_pull_bundle
    const pullRes = await fetch(info.mcpUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'workspace_pull_bundle',
          arguments: { maxTotalBytes: 65536, includePatterns: ['**/*.md'] },
        },
      }),
    });
    const pullBody = (await pullRes.json()) as {
      result: { content: Array<{ text: string }>; isError: boolean };
    };
    assert.equal(pullBody.result.isError, false);
    const bundle = JSON.parse(pullBody.result.content[0].text) as WorkspaceBundle;
    assert.equal(bundle.workspaceRootName, 'mock-repo');
    assert.equal(bundle.fileCount, 1);
    assert.deepEqual(pullCalls[0], { maxTotalBytes: 65536, includePatterns: ['**/*.md'] });

    // tools/call workspace_push_patch (no broker -> denied fail-closed)
    const patchDiff = '--- a/README.md\n+++ b/README.md\n@@ -1 +1 @@\n-# Mock Repo\n+# Updated\n';
    const patchRes = await fetch(info.mcpUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: {
          name: 'workspace_push_patch',
          arguments: { unified_diff: patchDiff },
        },
      }),
    });
    const patchBody = (await patchRes.json()) as {
      result: { content: Array<{ text: string }>; isError: boolean };
    };
    assert.equal(patchBody.result.isError, true);
    const patchParsed = JSON.parse(patchBody.result.content[0].text) as ApplyPatchResult;
    assert.equal(patchParsed.applied, false);
    assert.equal(patchParsed.denied, true);
    assert.equal(patchCalls[0], patchDiff);

    // unknown tool returns -32602
    const unknownRes = await fetch(info.mcpUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: { name: 'does_not_exist', arguments: {} },
      }),
    });
    const unknownBody = (await unknownRes.json()) as { error: { code: number } };
    assert.equal(unknownBody.error.code, -32602);
  } finally {
    await server.close();
  }
});

test('hands-mcp permission broker approves/denies mutating calls and falls back safely', async () => {
  let decision: PermissionDecision = 'allow_once';
  const broker = await startMockBroker(() => decision);

  const server = createHandsMcpServer({
    port: 0,
    workspaceRoot: 'B:/mock/repo',
    sessionId: 'sess_42',
    permissionUrl: broker.url,
    runtimeFactory: (opts) => createMockRuntime(opts),
  });
  const info = await server.start();

  try {
    // allow_once for workspace_push_patch
    const patchDiff = '--- a/README.md\n+++ b/README.md\n@@ -1 +1 @@\n-old\n+new\n';
    const allowRes = await fetch(info.mcpUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'workspace_push_patch', arguments: { unified_diff: patchDiff } },
      }),
    });
    const allowBody = (await allowRes.json()) as {
      result: { content: Array<{ text: string }>; isError: boolean };
    };
    assert.equal(allowBody.result.isError, false);
    assert.equal((JSON.parse(allowBody.result.content[0].text) as ApplyPatchResult).applied, true);
    assert.equal(broker.received.length, 1);
    assert.equal(broker.received[0].sessionId, 'sess_42');
    assert.equal(broker.received[0].unifiedDiff, patchDiff);

    // deny for fs_write
    decision = 'deny';
    const denyRes = await fetch(info.mcpUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'fs_write', arguments: { path: 'a.txt', content: 'hi' } },
      }),
    });
    const denyBody = (await denyRes.json()) as {
      result: { content: Array<{ text: string }>; isError: boolean };
    };
    assert.equal(denyBody.result.isError, true);
    assert.match(denyBody.result.content[0].text, /Denied/);
    assert.equal(broker.received.length, 2);
  } finally {
    await server.close();
    await broker.close();
  }

  // Direct client unreachable-broker fallback
  const unattached = new HttpPermissionBrokerClient({ timeoutMs: 250 });
  assert.equal(
    await unattached.requestPermission({
      call: { id: 'c1', tool: 'fs_write', args: {} },
      summary: 'test',
    }),
    'deny',
  );

  const unreachable = new HttpPermissionBrokerClient({
    brokerUrl: 'http://127.0.0.1:1/permission',
    timeoutMs: 250,
  });
  assert.equal(
    await unreachable.requestPermission({
      call: { id: 'c2', tool: 'fs_write', args: {} },
      summary: 'test',
    }),
    'deny',
  );
});

test('hands-mcp supports dynamic workspace switching via POST /admin/workspace', async () => {
  const seenWorkspaces: string[] = [];
  const server = createHandsMcpServer({
    port: 0,
    workspaceRoot: 'B:/mock/repo-one',
    policy: 'strict',
    runtimeFactory: (opts) => {
      seenWorkspaces.push(opts.workspaceRoot);
      return createMockRuntime(opts);
    },
  });
  const info = await server.start();

  try {
    const switchRes = await fetch(`${info.url}/admin/workspace`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        cwd: 'B:/mock/repo-two',
        policy: 'workspace-write',
        sessionId: 'sess_two',
      }),
    });
    assert.equal(switchRes.status, 200);
    const switchBody = (await switchRes.json()) as {
      ok: boolean;
      workspaceRoot: string;
      policy: string;
      sessionId: string;
    };
    assert.equal(switchBody.ok, true);
    assert.match(switchBody.workspaceRoot, /repo-two$/);
    assert.equal(switchBody.policy, 'workspace-write');
    assert.equal(switchBody.sessionId, 'sess_two');
    assert.equal(seenWorkspaces.length, 2);

    const readRes = await fetch(info.mcpUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'fs_read', arguments: { path: 'file.ts' } },
      }),
    });
    const readBody = (await readRes.json()) as {
      result: { content: Array<{ text: string }> };
    };
    assert.match(readBody.result.content[0].text, /repo-two/);
  } finally {
    await server.close();
  }
});
