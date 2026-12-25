import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { PassThrough } from 'node:stream';
import type { AddressInfo } from 'node:net';
import type {
  HandsToolCall,
  HandsToolResult,
  PermissionDecision,
  PermissionRequestPayload,
  PermissionResponsePayload,
  TurnStreamEvent,
} from '@muse-hands/shared';
import type {
  ApplyPatchResult,
  HandsRuntime,
  HandsRuntimeOptions,
  ToolDescriptor,
} from '@muse-hands/hands-runtime';
import { AcpServer, extractPromptPayload } from './acp-server.js';
import {
  AgentLoop,
  HandsCallStreamFilter,
  budgetFormattedResults,
  extractMissingMarkdownMediaAndLinks,
  formatVoiceClipMarkdown,
  stripRepeatedHarnessBoilerplate,
} from './loop.js';
import { buildSessionPreamble, detectGitBranch, formatToolCatalog } from './preamble.js';
import { ShimClient, ShimClientError } from './shim-client.js';

interface RecordedTurn {
  sessionId: string;
  text: string;
  attachments?: Array<{ localPath: string; mimeType: string; displayName?: string }>;
}

interface MockShimController {
  url: string;
  turns: RecordedTurn[];
  canceledSessions: string[];
  createdSessions: Array<{ sessionId: string; title?: string }>;
  authHeaders: Array<string | undefined>;
  close(): Promise<void>;
}

type TurnResponder = (
  req: { sessionId: string; text: string; turnIndex: number },
  emit: (event: TurnStreamEvent) => void,
  signal: AbortSignal,
) => Promise<void>;

async function startMockShim(
  responder: TurnResponder,
  options?: { bearerToken?: string },
): Promise<MockShimController> {
  const turns: RecordedTurn[] = [];
  const canceledSessions: string[] = [];
  const createdSessions: Array<{ sessionId: string; title?: string }> = [];
  const authHeaders: Array<string | undefined> = [];

  const server = http.createServer((req, res) => {
    authHeaders.push(req.headers.authorization);
    if (options?.bearerToken && req.headers.authorization !== `Bearer ${options.bearerToken}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unauthorized' }));
      return;
    }

    const url = new URL(req.url ?? '/', 'http://127.0.0.1');

    if (req.method === 'GET' && url.pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          serial: 'emulator-5554',
          driverMode: 'a11y-bridge',
          packageName: 'com.facebook.aura',
          appVersionCode: 12345,
          screenState: 'READY',
          activeSessionId: null,
          queueDepth: 0,
        }),
      );
      return;
    }

    if (req.method === 'POST' && url.pathname === '/sessions') {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          sessionId: string;
          title?: string;
        };
        createdSessions.push(body);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            sessionId: body.sessionId,
            museAnchorTag: `[T3:${body.sessionId}]`,
            createdAt: new Date().toISOString(),
          }),
        );
      });
      return;
    }

    const turnMatch = /^\/sessions\/([^/]+)\/turn$/.exec(url.pathname);
    if (req.method === 'POST' && turnMatch) {
      const sessionId = decodeURIComponent(turnMatch[1]);
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          text: string;
          attachments?: Array<{ localPath: string; mimeType: string; displayName?: string }>;
        };
        const turnIndex = turns.length;
        turns.push({ sessionId, text: body.text, attachments: body.attachments });

        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });

        const ac = new AbortController();
        res.on('close', () => ac.abort());

        const emit = (event: TurnStreamEvent) => {
          if (res.destroyed || res.writableEnded) return;
          res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
        };

        void responder({ sessionId, text: body.text, turnIndex }, emit, ac.signal)
          .catch((err) => {
            if (!ac.signal.aborted) {
              emit({
                type: 'turn.error',
                code: 'MOCK_ERROR',
                message: err instanceof Error ? err.message : String(err),
                retryable: false,
              });
            }
          })
          .finally(() => {
            if (!res.destroyed && !res.writableEnded) res.end();
          });
      });
      return;
    }

    const cancelMatch = /^\/sessions\/([^/]+)\/cancel$/.exec(url.pathname);
    if (req.method === 'POST' && cancelMatch) {
      const sessionId = decodeURIComponent(cancelMatch[1]);
      canceledSessions.push(sessionId);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ cancelled: true }));
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${addr.port}`,
    turns,
    canceledSessions,
    createdSessions,
    authHeaders,
    async close() {
      server.closeAllConnections?.();
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    },
  };
}

const FAKE_TOOLS: ToolDescriptor[] = [
  {
    name: 'fs_grep',
    mutating: false,
    description: 'Search text in workspace files',
    inputSchema: {
      type: 'object',
      properties: { pattern: { type: 'string' }, glob: { type: 'string' } },
      required: ['pattern'],
    },
  },
  {
    name: 'fs_read',
    mutating: false,
    description: 'Read a workspace file with line numbers',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        start_line: { type: 'number' },
        end_line: { type: 'number' },
      },
      required: ['path'],
    },
  },
  {
    name: 'fs_edit',
    mutating: true,
    description: 'Apply an exact search/replace edit with diff preview',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        old_text: { type: 'string' },
        new_text: { type: 'string' },
      },
      required: ['path', 'old_text', 'new_text'],
    },
  },
];

interface FakeRuntimeTracker {
  executedCalls: Array<{ call: HandsToolCall; startedAt: number; finishedAt: number }>;
  activeReadCount: number;
  maxConcurrentReads: number;
  editsApplied: HandsToolCall[];
}

function createFakeRuntimeFactory(tracker?: FakeRuntimeTracker) {
  return (options: HandsRuntimeOptions): HandsRuntime => {
    const allowedSessionTools = new Set<string>();
    const state = tracker ?? {
      executedCalls: [],
      activeReadCount: 0,
      maxConcurrentReads: 0,
      editsApplied: [],
    };

    return {
      workspaceRoot: options.workspaceRoot,
      policy: options.policy ?? 'strict',
      listTools() {
        return FAKE_TOOLS;
      },
      async execute(call: HandsToolCall): Promise<HandsToolResult> {
        const startedAt = Date.now();

        if (call.tool === 'fs_grep' || call.tool === 'fs_read') {
          state.activeReadCount++;
          state.maxConcurrentReads = Math.max(
            state.maxConcurrentReads,
            state.activeReadCount,
          );
          await new Promise((r) => setTimeout(r, 35));
          state.activeReadCount--;
          const result: HandsToolResult =
            call.tool === 'fs_grep'
              ? {
                  id: call.id,
                  tool: call.tool,
                  status: 'ok',
                  output: 'src/queue.ts:12: enqueue(item)',
                }
              : {
                  id: call.id,
                  tool: call.tool,
                  status: 'ok',
                  output: '  12 | enqueue(item) { return item; }',
                };
          state.executedCalls.push({ call, startedAt, finishedAt: Date.now() });
          return result;
        }

        if (call.tool === 'fs_edit') {
          const unifiedDiff = [
            `--- a/${String(call.args.path)}`,
            `+++ b/${String(call.args.path)}`,
            '@@ -12,1 +12,1 @@',
            `-  ${String(call.args.old_text)}`,
            `+  ${String(call.args.new_text)}`,
          ].join('\n');

          let decision: PermissionDecision = 'allow_once';
          if (
            options.policy !== 'full-auto' &&
            options.policy !== 'workspace-write' &&
            !allowedSessionTools.has(call.tool) &&
            options.onRequestPermission
          ) {
            decision = await options.onRequestPermission({
              call,
              summary: `Edit ${String(call.args.path)}`,
              unifiedDiff,
            });
            if (decision === 'allow_session') {
              allowedSessionTools.add(call.tool);
            }
          }

          if (decision === 'deny') {
            const denied: HandsToolResult = {
              id: call.id,
              tool: call.tool,
              status: 'denied',
              output: 'Permission denied by user',
              unifiedDiff,
            };
            state.executedCalls.push({ call, startedAt, finishedAt: Date.now() });
            return denied;
          }

          state.editsApplied.push(call);
          const ok: HandsToolResult = {
            id: call.id,
            tool: call.tool,
            status: 'ok',
            output: `Edited ${String(call.args.path)}`,
            unifiedDiff,
          };
          state.executedCalls.push({ call, startedAt, finishedAt: Date.now() });
          return ok;
        }

        const errRes: HandsToolResult = {
          id: call.id,
          tool: call.tool,
          status: 'error',
          output: `Unknown tool: ${call.tool}`,
        };
        state.executedCalls.push({ call, startedAt, finishedAt: Date.now() });
        return errRes;
      },
      async pullWorkspaceBundle() {
        return {
          workspaceRootName: path.basename(options.workspaceRoot),
          createdAt: new Date().toISOString(),
          fileCount: 0,
          totalBytes: 0,
          skippedFiles: [],
          files: [],
        };
      },
      async pushWorkspacePatch(): Promise<ApplyPatchResult> {
        return {
          applied: true,
          filesTouched: [],
          summary: 'noop',
          unifiedDiff: '',
        };
      },
    };
  };
}

test('ShimClient supports health, createSession, SSE submitTurn, auth, and cancelTurn', async () => {
  const shim = await startMockShim(
    async ({ text }, emit) => {
      emit({ type: 'turn.started', turnId: 't1' });
      emit({ type: 'turn.delta', textDelta: 'Echo: ', snapshotChars: 6 });
      emit({ type: 'turn.delta', textDelta: text, snapshotChars: 6 + text.length });
      emit({
        type: 'turn.done',
        turnId: 't1',
        fullMarkdown: `Echo: ${text}`,
        captureMethod: 'clipboard_copy',
        durationMs: 42,
      });
    },
    { bearerToken: 'secret-tok' },
  );

  try {
    const unauthorized = new ShimClient({ baseUrl: shim.url });
    await assert.rejects(() => unauthorized.health(), ShimClientError);

    const client = new ShimClient({ baseUrl: shim.url, bearerToken: 'secret-tok' });
    const health = await client.health();
    assert.equal(health.ok, true);
    assert.equal(health.packageName, 'com.facebook.aura');

    const session = await client.createSession({ sessionId: 's_test', title: 'Test' });
    assert.equal(session.sessionId, 's_test');
    assert.equal(session.museAnchorTag, '[T3:s_test]');

    const events: TurnStreamEvent[] = [];
    for await (const ev of client.submitTurn('s_test', { text: 'hello' })) {
      events.push(ev);
    }
    assert.deepEqual(
      events.map((e) => e.type),
      ['turn.started', 'turn.delta', 'turn.delta', 'turn.done'],
    );
    const done = events[events.length - 1];
    assert.equal(done.type, 'turn.done');
    assert.equal(done.fullMarkdown, 'Echo: hello');

    await client.cancelTurn('s_test');
    assert.deepEqual(shim.canceledSessions, ['s_test']);
  } finally {
    await shim.close();
  }
});

test('buildSessionPreamble and detectGitBranch emit full local/cloud boundary context', () => {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-acp-git-'));
  const tmpWorktree = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-acp-wt-'));
  try {
    fs.mkdirSync(path.join(tmpRepo, '.git'), { recursive: true });
    fs.writeFileSync(path.join(tmpRepo, '.git', 'HEAD'), 'ref: refs/heads/feat/hands-acp\n');
    assert.equal(detectGitBranch(tmpRepo), 'feat/hands-acp');

    fs.writeFileSync(
      path.join(tmpWorktree, '.git'),
      `gitdir: ${path.join(tmpRepo, '.git')}\n`,
    );
    assert.equal(detectGitBranch(tmpWorktree), 'feat/hands-acp');

    const preamble = buildSessionPreamble({
      museAnchorTag: '[T3:abc123]',
      workspaceRoot: tmpRepo,
      platform: 'win32',
      shell: 'pwsh',
      gitBranch: 'feat/hands-acp',
      toolCatalogPrompt: formatToolCatalog(FAKE_TOOLS),
    });
    assert.match(preamble, /\[T3:abc123\]/);
    assert.match(preamble, /feat\/hands-acp/);
    assert.match(preamble, /LOCAL WORKSTATION vs\. MUSE CLOUD VM/);
    assert.match(preamble, /Batch independent read-only calls/);
    assert.match(preamble, /"tool":\s*"fs_grep"/);
    assert.ok(
      preamble.length < 1800,
      `Expected compact Turn-1 preamble (<1800 chars), got ${preamble.length}`,
    );
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
    fs.rmSync(tmpWorktree, { recursive: true, force: true });
  }
});

test('ACP end-to-end: initialize -> session/new -> parallel reads + approved fs_edit with diff -> preamble sent once', async () => {
  const tracker: FakeRuntimeTracker = {
    executedCalls: [],
    activeReadCount: 0,
    maxConcurrentReads: 0,
    editsApplied: [],
  };

  const shim = await startMockShim(async ({ turnIndex }, emit) => {
    if (turnIndex === 0) {
      const reply = [
        'Inspecting queue in parallel.',
        '<hands_call id="r1">{"tool": "fs_grep", "args": {"pattern": "enqueue"}}</hands_call>',
        '<hands_call id="r2">{"tool": "fs_read", "args": {"path": "src/queue.ts", "start_line": 1, "end_line": 40}}</hands_call>',
      ].join('\n');
      emit({ type: 'turn.delta', textDelta: reply, snapshotChars: reply.length });
      emit({
        type: 'turn.done',
        turnId: 't0',
        fullMarkdown: reply,
        captureMethod: 'clipboard_copy',
        durationMs: 10,
      });
      return;
    }

    if (turnIndex === 1) {
      const reply =
        '<hands_call id="e1">{"tool": "fs_edit", "args": {"path": "src/queue.ts", "old_text": "return item;", "new_text": "return this.push(item);"}}</hands_call>';
      emit({ type: 'turn.delta', textDelta: reply, snapshotChars: reply.length });
      emit({
        type: 'turn.done',
        turnId: 't1',
        fullMarkdown: reply,
        captureMethod: 'clipboard_copy',
        durationMs: 10,
      });
      return;
    }

    if (turnIndex === 2) {
      emit({
        type: 'turn.human_required',
        reason: 'SENTINEL_PENDING',
        message: 'Approve action in emulator',
        scrcpyLaunched: true,
      });
      const finalReply = 'Fixed src/queue.ts cleanly.';
      emit({ type: 'turn.delta', textDelta: finalReply, snapshotChars: finalReply.length });
      emit({
        type: 'turn.done',
        turnId: 't2',
        fullMarkdown: finalReply,
        captureMethod: 'clipboard_copy',
        durationMs: 10,
      });
      return;
    }

    const followUp = 'Second turn complete.';
    emit({
      type: 'turn.done',
      turnId: 't3',
      fullMarkdown: followUp,
      captureMethod: 'a11y_tree',
      durationMs: 5,
    });
  });

  const clientToServer = new PassThrough();
  const serverToClient = new PassThrough();
  const server = new AcpServer({
    input: clientToServer,
    output: serverToClient,
    shimBaseUrl: shim.url,
    policy: 'strict',
    runtimeFactory: createFakeRuntimeFactory(tracker),
  });

  // Wire bidirectional test client cleanly onto the same PassThrough pair.
  const notifications: Array<{ method: string; params: Record<string, unknown> }> = [];
  const permissionRequests: Array<Record<string, unknown>> = [];
  const pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void }
  >();
  let nextId = 1;
  const rl = readline.createInterface({ input: serverToClient, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const msg = JSON.parse(line) as Record<string, unknown>;
    if (msg.method === 'session/request_permission' && msg.id !== undefined) {
      permissionRequests.push(msg.params as Record<string, unknown>);
      clientToServer.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { outcome: { outcome: 'selected', optionId: 'allow_once' } },
        })}\n`,
      );
      return;
    }
    if (typeof msg.method === 'string') {
      notifications.push({
        method: msg.method,
        params: (msg.params ?? {}) as Record<string, unknown>,
      });
      return;
    }
    const entry = pending.get(Number(msg.id));
    if (!entry) return;
    pending.delete(Number(msg.id));
    if (msg.error) {
      entry.reject(new Error((msg.error as { message: string }).message));
    } else {
      entry.resolve(msg.result);
    }
  });
  const rpc = (method: string, params: Record<string, unknown> = {}) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve: (v) => resolve(v as Record<string, unknown>), reject });
      clientToServer.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  try {
    await server.start();

    const init = await rpc('initialize', { protocolVersion: 1 });
    assert.equal(init.protocolVersion, 1);
    assert.equal((init.agentInfo as { name: string }).name, 'muse-hands-acp');
    assert.deepEqual((init.agentCapabilities as Record<string, unknown>).mcpCapabilities, {
      http: true,
      sse: true,
    });

    const created = await rpc('session/new', { cwd: process.cwd(), title: 'Fix queue' });
    const sessionId = created.sessionId as string;
    assert.ok(sessionId);

    const promptRes = await rpc('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: 'Fix the race condition in src/queue.ts' }],
    });
    assert.equal(promptRes.stopReason, 'end_turn');

    // Parallel read execution verified.
    assert.equal(tracker.maxConcurrentReads, 2);
    assert.equal(tracker.editsApplied.length, 1);

    // Turn 1 included preamble, Turn 2 received <hands_result>.
    assert.match(shim.turns[0].text, /Tool Protocol Preamble/);
    assert.match(shim.turns[1].text, /<hands_result id="r1" tool="fs_grep" status="ok">/);
    assert.match(shim.turns[1].text, /<hands_result id="r2" tool="fs_read" status="ok">/);

    // Permission dialog included unified diff preview.
    assert.equal(permissionRequests.length, 1);
    const permToolCall = permissionRequests[0].toolCall as {
      content: Array<{ content: { text: string } }>;
    };
    assert.match(permToolCall.content[0].content.text, /--- a\/src\/queue\.ts/);

    // Verify tool_call_update emitted unifiedDiff and human_required was surfaced.
    const updates = notifications
      .filter((n) => n.method === 'session/update')
      .map((n) => n.params.update as Record<string, unknown>);
    const editUpdate = updates.find(
      (u) => u.sessionUpdate === 'tool_call_update' && u.toolCallId === 'e1',
    );
    assert.ok(editUpdate);
    assert.equal(editUpdate.status, 'completed');
    assert.match(
      String((editUpdate.rawOutput as Record<string, unknown>).unifiedDiff),
      /\+  return this\.push\(item\);/,
    );
    assert.ok(
      updates.some(
        (u) =>
          u.sessionUpdate === 'agent_thought_chunk' &&
          String((u.content as { text: string }).text).includes('WAITING_FOR_HUMAN: SENTINEL_PENDING'),
      ),
    );

    // Second user prompt in same session must NOT prepend preamble again.
    const prompt2 = await rpc('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: 'Follow up question' }],
    });
    assert.equal(prompt2.stopReason, 'end_turn');
    assert.equal(shim.turns[3].text, 'Follow up question');
  } finally {
    rl.close();
    await server.close();
    await shim.close();
  }
});

test('ACP session/request_permission deny blocks mutating tool and reports status="denied"', async () => {
  const tracker: FakeRuntimeTracker = {
    executedCalls: [],
    activeReadCount: 0,
    maxConcurrentReads: 0,
    editsApplied: [],
  };

  const shim = await startMockShim(async ({ turnIndex }, emit) => {
    const reply =
      turnIndex === 0
        ? '<hands_call id="e1">{"tool": "fs_edit", "args": {"path": "README.md", "old_text": "a", "new_text": "b"}}</hands_call>'
        : 'Understood, edit was denied.';
    emit({
      type: 'turn.done',
      turnId: `t${turnIndex}`,
      fullMarkdown: reply,
      captureMethod: 'clipboard_copy',
      durationMs: 5,
    });
  });

  const inStream = new PassThrough();
  const outStream = new PassThrough();
  const server = new AcpServer({
    input: inStream,
    output: outStream,
    shimBaseUrl: shim.url,
    policy: 'strict',
    runtimeFactory: createFakeRuntimeFactory(tracker),
  });

  const pending = new Map<number, (v: unknown) => void>();
  let nextId = 1;
  const rl = readline.createInterface({ input: outStream, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const msg = JSON.parse(line) as Record<string, unknown>;
    if (msg.method === 'session/request_permission') {
      inStream.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { outcome: { outcome: 'selected', optionId: 'deny' } },
        })}\n`,
      );
      return;
    }
    if (msg.id !== undefined) {
      pending.get(Number(msg.id))?.(msg.result);
      pending.delete(Number(msg.id));
    }
  });
  const rpc = (method: string, params: Record<string, unknown> = {}) =>
    new Promise<Record<string, unknown>>((resolve) => {
      const id = nextId++;
      pending.set(id, (v) => resolve(v as Record<string, unknown>));
      inStream.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  try {
    await server.start();
    const created = await rpc('session/new', { cwd: process.cwd() });
    const res = await rpc('session/prompt', {
      sessionId: created.sessionId,
      prompt: [{ type: 'text', text: 'Update README' }],
    });
    assert.equal(res.stopReason, 'end_turn');
    assert.equal(tracker.editsApplied.length, 0);
    assert.match(shim.turns[1].text, /<hands_result id="e1" tool="fs_edit" status="denied">/);
  } finally {
    rl.close();
    await server.close();
    await shim.close();
  }
});

test('AgentLoop performs automatic <hands_error> self-repair and enforces maxToolRounds', async () => {
  const shim = await startMockShim(async ({ turnIndex }, emit) => {
    if (turnIndex === 0) {
      emit({
        type: 'turn.done',
        turnId: 't0',
        fullMarkdown: '<hands_call id="bad">{not valid json}</hands_call>',
        captureMethod: 'clipboard_copy',
        durationMs: 5,
      });
      return;
    }
    if (turnIndex === 1) {
      emit({
        type: 'turn.done',
        turnId: 't1',
        fullMarkdown: '<hands_call id="ok1">{"tool": "fs_grep", "args": {"pattern": "x"}}</hands_call>',
        captureMethod: 'clipboard_copy',
        durationMs: 5,
      });
      return;
    }
    emit({
      type: 'turn.done',
      turnId: 't2',
      fullMarkdown: 'Recovered and completed.',
      captureMethod: 'clipboard_copy',
      durationMs: 5,
    });
  });

  try {
    const runtime = createFakeRuntimeFactory()({ workspaceRoot: process.cwd() });
    const loop = new AgentLoop({
      shimClient: new ShimClient({ baseUrl: shim.url }),
      runtime,
      museSessionId: 's_repair',
      museAnchorTag: '[T3:s_repair]',
      config: { shimBaseUrl: shim.url, maxRepairRetries: 2, maxToolRounds: 5 },
    });
    const res = await loop.run('Find x');
    assert.equal(res.stopReason, 'end_turn');
    assert.equal(res.repairRetries, 1);
    assert.equal(res.toolRounds, 1);
    assert.equal(res.finalText, 'Recovered and completed.');
    assert.match(shim.turns[1].text, /<hands_error id="bad">/);
    assert.match(shim.turns[2].text, /<hands_result id="ok1" tool="fs_grep" status="ok">/);
  } finally {
    await shim.close();
  }

  // Test maxToolRounds cap.
  const loopShim = await startMockShim(async ({ turnIndex }, emit) => {
    emit({
      type: 'turn.done',
      turnId: `l${turnIndex}`,
      fullMarkdown: `<hands_call id="c${turnIndex}">{"tool": "fs_grep", "args": {"pattern": "loop"}}</hands_call>`,
      captureMethod: 'clipboard_copy',
      durationMs: 1,
    });
  });

  try {
    const runtime = createFakeRuntimeFactory()({ workspaceRoot: process.cwd() });
    const loop = new AgentLoop({
      shimClient: new ShimClient({ baseUrl: loopShim.url }),
      runtime,
      museSessionId: 's_cap',
      museAnchorTag: '[T3:s_cap]',
      config: { shimBaseUrl: loopShim.url, maxToolRounds: 2 },
    });
    const res = await loop.run('Loop forever');
    assert.equal(res.stopReason, 'max_turn_requests');
    assert.equal(res.toolRounds, 2);
  } finally {
    await loopShim.close();
  }
});

test('ACP session/cancel aborts active streaming turn and calls shim cancelTurn', async () => {
  const shim = await startMockShim(async (_req, emit, signal) => {
    emit({ type: 'turn.started', turnId: 'slow' });
    emit({ type: 'turn.delta', textDelta: 'Working...', snapshotChars: 10 });
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 10_000);
      signal.addEventListener(
        'abort',
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
    });
  });

  const inStream = new PassThrough();
  const outStream = new PassThrough();
  const server = new AcpServer({
    input: inStream,
    output: outStream,
    shimBaseUrl: shim.url,
    runtimeFactory: createFakeRuntimeFactory(),
  });

  const pending = new Map<number, (v: unknown) => void>();
  let nextId = 1;
  let sawDelta = false;
  let onDelta: (() => void) | null = null;
  const rl = readline.createInterface({ input: outStream, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const msg = JSON.parse(line) as Record<string, unknown>;
    if (msg.method === 'session/update') {
      const update = (msg.params as { update: { sessionUpdate: string } }).update;
      if (update.sessionUpdate === 'agent_message_chunk' && !sawDelta) {
        sawDelta = true;
        onDelta?.();
      }
      return;
    }
    if (msg.id !== undefined) {
      pending.get(Number(msg.id))?.(msg.result);
      pending.delete(Number(msg.id));
    }
  });
  const rpc = (method: string, params: Record<string, unknown> = {}) =>
    new Promise<Record<string, unknown>>((resolve) => {
      const id = nextId++;
      pending.set(id, (v) => resolve(v as Record<string, unknown>));
      inStream.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  try {
    await server.start();
    const created = await rpc('session/new', { cwd: process.cwd() });
    const sessionId = created.sessionId as string;

    const deltaSeen = new Promise<void>((resolve) => {
      onDelta = resolve;
    });
    const promptPromise = rpc('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: 'Do slow task' }],
    });

    await deltaSeen;
    inStream.write(
      `${JSON.stringify({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } })}\n`,
    );

    const promptResult = await promptPromise;
    assert.equal(promptResult.stopReason, 'cancelled');
    assert.ok(shim.canceledSessions.includes(sessionId));
  } finally {
    rl.close();
    await server.close();
    await shim.close();
  }
});

test('PermissionBroker IPC server relays POST /permission to ACP session/request_permission', async () => {
  const shim = await startMockShim(async (_req, emit) => {
    emit({
      type: 'turn.done',
      turnId: 't0',
      fullMarkdown: 'ok',
      captureMethod: 'clipboard_copy',
      durationMs: 1,
    });
  });

  const inStream = new PassThrough();
  const outStream = new PassThrough();
  const server = new AcpServer({
    input: inStream,
    output: outStream,
    shimBaseUrl: shim.url,
    permissionBrokerPort: 0,
    runtimeFactory: createFakeRuntimeFactory(),
  });

  let nextOptionId = 'allow_session';
  const pending = new Map<number, (v: unknown) => void>();
  let nextId = 1;
  const rl = readline.createInterface({ input: outStream, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const msg = JSON.parse(line) as Record<string, unknown>;
    if (msg.method === 'session/request_permission') {
      inStream.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { outcome: { outcome: 'selected', optionId: nextOptionId } },
        })}\n`,
      );
      return;
    }
    if (msg.id !== undefined) {
      pending.get(Number(msg.id))?.(msg.result);
      pending.delete(Number(msg.id));
    }
  });
  const rpc = (method: string, params: Record<string, unknown> = {}) =>
    new Promise<Record<string, unknown>>((resolve) => {
      const id = nextId++;
      pending.set(id, (v) => resolve(v as Record<string, unknown>));
      inStream.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  try {
    await server.start();
    const addr = server.permissionBrokerAddress();
    assert.ok(addr);

    // No session yet -> safe deny.
    const payload: PermissionRequestPayload = {
      call: { id: 'mcp1', tool: 'workspace_push_patch', args: { unified_diff: 'diff' } },
      summary: 'Apply VM patch',
      unifiedDiff: '--- a/x.ts\n+++ b/x.ts\n@@ -1 +1 @@\n-a\n+b',
    };
    const noSessionRes = await fetch(`${addr.url}/permission`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    assert.equal(noSessionRes.status, 200);
    const noSessionBody = (await noSessionRes.json()) as PermissionResponsePayload;
    assert.equal(noSessionBody.decision, 'deny');

    // Bad payload -> 400.
    const badRes = await fetch(`${addr.url}/permission`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ oops: true }),
    });
    assert.equal(badRes.status, 400);

    // With active session -> relays to ACP client and returns decision.
    const created = await rpc('session/new', { cwd: process.cwd() });
    assert.ok(created.sessionId);

    const allowRes = await fetch(`${addr.url}/permission`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...payload, sessionId: created.sessionId }),
    });
    assert.equal(allowRes.status, 200);
    const allowBody = (await allowRes.json()) as PermissionResponsePayload;
    assert.equal(allowBody.decision, 'allow_session');

    nextOptionId = 'deny';
    const denyRes = await fetch(`${addr.url}/permission`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    assert.equal(denyRes.status, 200);
    const denyBody = (await denyRes.json()) as PermissionResponsePayload;
    assert.equal(denyBody.decision, 'deny');
  } finally {
    rl.close();
    await server.close();
    await shim.close();
  }
});

test('budgetFormattedResults trims oversized tool outputs while keeping XML framing', () => {
  const big = 'A'.repeat(5000);
  const formatted = budgetFormattedResults(
    [
      { id: 'c1', tool: 'fs_read', status: 'ok', output: big },
      { id: 'c2', tool: 'fs_grep', status: 'ok', output: 'short' },
    ],
    600,
  );
  assert.ok(formatted.length <= 600);
  assert.match(formatted, /<hands_result id="c1" tool="fs_read" status="ok" truncated="true">/);
  assert.match(formatted, /<\/hands_result>/);
  assert.match(formatted, /<hands_result id="c2" tool="fs_grep" status="ok">/);
});

test('AgentLoop stops gracefully after maxRepairRetries and keeps mixed batch order', async () => {
  const badShim = await startMockShim(async ({ turnIndex }, emit) => {
    emit({
      type: 'turn.done',
      turnId: `bad${turnIndex}`,
      fullMarkdown: `<hands_call id="b${turnIndex}">{broken</hands_call>`,
      captureMethod: 'clipboard_copy',
      durationMs: 1,
    });
  });

  try {
    const runtime = createFakeRuntimeFactory()({ workspaceRoot: process.cwd() });
    const loop = new AgentLoop({
      shimClient: new ShimClient({ baseUrl: badShim.url }),
      runtime,
      museSessionId: 's_bad',
      museAnchorTag: '[T3:s_bad]',
      config: { shimBaseUrl: badShim.url, maxRepairRetries: 2 },
    });
    const res = await loop.run('Broken loop');
    assert.equal(res.stopReason, 'end_turn');
    assert.equal(res.repairRetries, 2);
    assert.equal(res.turnCount, 3);
    assert.match(res.finalText, /Unable to parse <hands_call>/);
  } finally {
    await badShim.close();
  }

  const orderShim = await startMockShim(async ({ turnIndex }, emit) => {
    const reply =
      turnIndex === 0
        ? [
            '<hands_call id="m1">{"tool": "fs_edit", "args": {"path": "a.ts", "old_text": "1", "new_text": "2"}}</hands_call>',
            '<hands_call id="r1">{"tool": "fs_grep", "args": {"pattern": "a"}}</hands_call>',
            '<hands_call id="m2">{"tool": "fs_edit", "args": {"path": "b.ts", "old_text": "3", "new_text": "4"}}</hands_call>',
          ].join('\n')
        : 'All ordered edits finished.';
    emit({
      type: 'turn.done',
      turnId: `ord${turnIndex}`,
      fullMarkdown: reply,
      captureMethod: 'clipboard_copy',
      durationMs: 1,
    });
  });

  try {
    const tracker: FakeRuntimeTracker = {
      executedCalls: [],
      activeReadCount: 0,
      maxConcurrentReads: 0,
      editsApplied: [],
    };
    const runtime = createFakeRuntimeFactory(tracker)({
      workspaceRoot: process.cwd(),
      policy: 'full-auto',
    });
    const loop = new AgentLoop({
      shimClient: new ShimClient({ baseUrl: orderShim.url }),
      runtime,
      museSessionId: 's_ord',
      museAnchorTag: '[T3:s_ord]',
      config: { shimBaseUrl: orderShim.url },
    });
    const res = await loop.run('Mixed batch');
    assert.equal(res.stopReason, 'end_turn');
    // Read ran before mutating edits, edits ran sequentially m1 -> m2.
    assert.deepEqual(
      tracker.executedCalls.map((e) => e.call.id),
      ['r1', 'm1', 'm2'],
    );
    // Consolidated <hands_result> preserved original reply ordering: m1, r1, m2.
    const idxM1 = orderShim.turns[1].text.indexOf('id="m1"');
    const idxR1 = orderShim.turns[1].text.indexOf('id="r1"');
    const idxM2 = orderShim.turns[1].text.indexOf('id="m2"');
    assert.ok(idxM1 >= 0 && idxR1 > idxM1 && idxM2 > idxR1);
  } finally {
    await orderShim.close();
  }
});

test('ACP session/new discovers HTTP/SSE MCP tools, tolerates unreachable servers, and executes mcp__* calls end-to-end', async () => {
  const mcpRequests: Array<{ method: string; sessionId?: string; auth?: string; params?: unknown }> = [];
  const mcpServer = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        id?: string | number;
        method: string;
        params?: Record<string, unknown>;
      };
      const sid = typeof req.headers['mcp-session-id'] === 'string' ? req.headers['mcp-session-id'] : undefined;
      mcpRequests.push({
        method: body.method,
        sessionId: sid,
        auth: req.headers.authorization,
        params: body.params,
      });

      if (body.method === 'initialize') {
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Mcp-Session-Id': 'mcp_sess_42',
        });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              protocolVersion: '2025-03-26',
              capabilities: { tools: {} },
              serverInfo: { name: 'mock-studio-mcp', version: '0.1.0' },
            },
          }),
        );
        return;
      }

      if (body.method === 'notifications/initialized') {
        res.writeHead(202);
        res.end();
        return;
      }

      if (body.method === 'tools/list') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              tools: [
                {
                  name: 'get_status',
                  description: 'Read studio daemon status',
                  inputSchema: { type: 'object', properties: { filter: { type: 'string' } } },
                  annotations: { readOnlyHint: true },
                },
                {
                  name: 'run_action',
                  description: 'Execute a studio action via SSE response',
                  inputSchema: {
                    type: 'object',
                    properties: { target: { type: 'string' } },
                    required: ['target'],
                  },
                },
              ],
            },
          }),
        );
        return;
      }

      if (body.method === 'tools/call') {
        const toolName = String(body.params?.name ?? '');
        const args = (body.params?.arguments ?? {}) as Record<string, unknown>;
        if (toolName === 'run_action') {
          // Exercise Streamable HTTP text/event-stream response path.
          res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
          res.write(': keepalive\n\n');
          res.write(
            `event: message\ndata: ${JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: {
                content: [{ type: 'text', text: `SSE_ACTION_OK:${String(args.target)}` }],
              },
            })}\n\n`,
          );
          res.end();
          return;
        }

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              content: [{ type: 'text', text: `JSON_STATUS_OK:${String(args.filter ?? 'all')}` }],
            },
          }),
        );
        return;
      }

      res.writeHead(404);
      res.end();
    });
  });

  await new Promise<void>((resolve) => mcpServer.listen(0, '127.0.0.1', resolve));
  const mcpAddr = mcpServer.address() as AddressInfo;
  const mcpUrl = `http://127.0.0.1:${mcpAddr.port}/mcp`;

  const shim = await startMockShim(async ({ turnIndex }, emit) => {
    if (turnIndex === 0) {
      const reply = [
        '<hands_call id="m1">{"tool": "mcp__studio_mock__get_status", "args": {"filter": "shim"}}</hands_call>',
        '<hands_call id="m2">{"tool": "mcp__studio_mock__run_action", "args": {"target": "restart"}}</hands_call>',
      ].join('\n');
      emit({ type: 'turn.delta', textDelta: reply, snapshotChars: reply.length });
      emit({
        type: 'turn.done',
        turnId: 't0',
        fullMarkdown: reply,
        captureMethod: 'clipboard_copy',
        durationMs: 5,
      });
      return;
    }

    const finalText = 'Both MCP tools succeeded.';
    emit({ type: 'turn.delta', textDelta: finalText, snapshotChars: finalText.length });
    emit({
      type: 'turn.done',
      turnId: 't1',
      fullMarkdown: finalText,
      captureMethod: 'clipboard_copy',
      durationMs: 5,
    });
  });

  const logs: string[] = [];
  const inStream = new PassThrough();
  const outStream = new PassThrough();
  const server = new AcpServer({
    input: inStream,
    output: outStream,
    shimBaseUrl: shim.url,
    runtimeFactory: createFakeRuntimeFactory(),
    logger: (msg) => logs.push(msg),
  });

  const updates: Array<Record<string, unknown>> = [];
  const pending = new Map<number, (v: unknown) => void>();
  let nextId = 1;
  const rl = readline.createInterface({ input: outStream, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const msg = JSON.parse(line) as Record<string, unknown>;
    if (msg.method === 'session/update') {
      updates.push((msg.params as { update: Record<string, unknown> }).update);
      return;
    }
    if (msg.id !== undefined) {
      pending.get(Number(msg.id))?.(msg.result);
      pending.delete(Number(msg.id));
    }
  });
  const rpc = (method: string, params: Record<string, unknown> = {}) =>
    new Promise<Record<string, unknown>>((resolve) => {
      const id = nextId++;
      pending.set(id, (v) => resolve(v as Record<string, unknown>));
      inStream.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  try {
    await server.start();

    const init = await rpc('initialize', { protocolVersion: 1 });
    assert.deepEqual((init.agentCapabilities as Record<string, unknown>).mcpCapabilities, {
      http: true,
      sse: true,
    });

    // Include reachable HTTP server, unreachable HTTP server, and broken stdio command (must not crash).
    const created = await rpc('session/new', {
      cwd: process.cwd(),
      mcpServers: [
        {
          name: 'studio.mock',
          type: 'http',
          url: mcpUrl,
          headers: [{ name: 'Authorization', value: 'Bearer mcp-secret' }],
        },
        {
          name: 'unreachable-mcp',
          type: 'sse',
          url: 'http://127.0.0.1:1/mcp',
        },
        {
          name: 'broken-stdio',
          type: 'stdio',
          command: '__nonexistent_mcp_binary_for_test__',
        },
      ],
    });
    assert.ok(created.sessionId);
    assert.ok(logs.some((l) => l.includes('Failed to connect MCP server "unreachable-mcp"')));
    assert.ok(logs.some((l) => l.includes('Failed to connect MCP server "broken-stdio"')));

    const promptRes = await rpc('session/prompt', {
      sessionId: created.sessionId,
      prompt: [{ type: 'text', text: 'Check studio status and run action' }],
    });
    assert.equal(promptRes.stopReason, 'end_turn');

    // Turn-1 preamble includes namespaced MCP tools.
    assert.match(shim.turns[0].text, /mcp__studio_mock__get_status/);
    assert.match(shim.turns[0].text, /mcp__studio_mock__run_action/);

    // Turn-2 received formatted <hands_result> for both JSON and SSE responses.
    assert.match(
      shim.turns[1].text,
      /<hands_result id="m1" tool="mcp__studio_mock__get_status" status="ok">\s*JSON_STATUS_OK:shim\s*<\/hands_result>/,
    );
    assert.match(
      shim.turns[1].text,
      /<hands_result id="m2" tool="mcp__studio_mock__run_action" status="ok">\s*SSE_ACTION_OK:restart\s*<\/hands_result>/,
    );

    // Verify Mcp-Session-Id and Authorization headers were propagated.
    const listReq = mcpRequests.find((r) => r.method === 'tools/list');
    assert.equal(listReq?.sessionId, 'mcp_sess_42');
    assert.equal(listReq?.auth, 'Bearer mcp-secret');

    // Verify no raw <hands_call> leaked into user-facing message chunks.
    const messageChunks = updates
      .filter((u) => u.sessionUpdate === 'agent_message_chunk')
      .map((u) => (u.content as { text: string }).text)
      .join('');
    assert.equal(messageChunks, 'Both MCP tools succeeded.');
  } finally {
    rl.close();
    await server.close();
    await shim.close();
    mcpServer.closeAllConnections?.();
    await new Promise<void>((resolve) => mcpServer.close(() => resolve()));
  }
});

test('AgentLoop streaming emits each prose char once without turn.done duplication or <hands_call> leakage', async () => {
  // 1. Streaming deltas + turn.done with differing markdown lengths must NEVER duplicate or append stale suffix.
  const dedupeShim = await startMockShim(async ({ turnIndex }, emit) => {
    if (turnIndex === 0) {
      emit({ type: 'turn.delta', textDelta: 'ALP', snapshotChars: 3 });
      emit({ type: 'turn.delta', textDelta: 'HA_1', snapshotChars: 7 });
      emit({
        type: 'turn.done',
        turnId: 't0',
        fullMarkdown: '**ALPHA_1**',
        captureMethod: 'clipboard_copy',
        durationMs: 5,
      });
      return;
    }
    if (turnIndex === 1) {
      // Streaming prose + split fenced <hands_call> + trailing prose -> XML must be stripped cleanly.
      const chunks = [
        'Checking 2 <',
        ' 3 first.\n```x',
        'ml\n<hands_',
        'call id="c1">{"tool":"fs_grep","args":{"pattern":"x"}}</hands_',
        'call>\n```',
      ];
      for (const ch of chunks) {
        emit({ type: 'turn.delta', textDelta: ch, snapshotChars: ch.length });
      }
      emit({
        type: 'turn.done',
        turnId: 't1',
        fullMarkdown: chunks.join(''),
        captureMethod: 'clipboard_copy',
        durationMs: 5,
      });
      return;
    }
    // Non-streaming turn (only turn.done) emits final prose exactly once.
    emit({
      type: 'turn.done',
      turnId: 't2',
      fullMarkdown: 'BETA_2',
      captureMethod: 'a11y_tree',
      durationMs: 5,
    });
  });

  try {
    const runtime = createFakeRuntimeFactory()({ workspaceRoot: process.cwd() });
    const loop = new AgentLoop({
      shimClient: new ShimClient({ baseUrl: dedupeShim.url }),
      runtime,
      museSessionId: 's_stream',
      museAnchorTag: '[T3:s_stream]',
      config: { shimBaseUrl: dedupeShim.url },
    });

    const turn1Chunks: string[] = [];
    const res1 = await loop.run('Prompt 1', undefined, {
      onAssistantDelta: (c) => turn1Chunks.push(c),
    });
    assert.equal(res1.stopReason, 'end_turn');
    assert.equal(turn1Chunks.join(''), 'ALPHA_1');

    const turn2Chunks: string[] = [];
    const res2 = await loop.run('Prompt 2', undefined, {
      onAssistantDelta: (c) => turn2Chunks.push(c),
    });
    assert.equal(res2.stopReason, 'end_turn');
    assert.equal(res2.finalText, 'BETA_2');
    assert.equal(turn2Chunks.join(''), 'Checking 2 < 3 first.\nBETA_2');
    assert.ok(!turn2Chunks.join('').includes('<hands_call'));
  } finally {
    await dedupeShim.close();
  }

  // 2. Direct HandsCallStreamFilter check across 1-char chunking with mixed code fences and <hands_call>.
  const filter = new HandsCallStreamFilter();
  const sample =
    'Intro `inline` and\n```ts\nconst ok = 1 < 2;\n```\nBefore\n<hands_call id="x">{"tool":"fs_list","args":{}}</hands_call>\nAfter <';
  let filtered = '';
  for (const ch of sample) {
    filtered += filter.push(ch);
  }
  filtered += filter.flush();
  assert.equal(filtered, 'Intro `inline` and\n```ts\nconst ok = 1 < 2;\n```\nBefore\nAfter <');
});

test('ACP initialize advertises authMethods and session/close cleans up session cleanly', async () => {
  const shim = await startMockShim(async (_req, emit) => {
    emit({
      type: 'turn.done',
      turnId: 't0',
      fullMarkdown: 'ok',
      captureMethod: 'a11y_tree',
      durationMs: 1,
    });
  });

  const inStream = new PassThrough();
  const outStream = new PassThrough();
  const server = new AcpServer({
    input: inStream,
    output: outStream,
    shimBaseUrl: shim.url,
    runtimeFactory: createFakeRuntimeFactory(),
  });

  const pending = new Map<number, (msg: Record<string, unknown>) => void>();
  let nextId = 1;
  const rl = readline.createInterface({ input: outStream, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const msg = JSON.parse(line) as Record<string, unknown>;
    if (msg.id !== undefined) {
      pending.get(Number(msg.id))?.(msg);
      pending.delete(Number(msg.id));
    }
  });
  const rpc = (method: string, params: Record<string, unknown> = {}) =>
    new Promise<Record<string, unknown>>((resolve) => {
      const id = nextId++;
      pending.set(id, resolve);
      inStream.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  try {
    await server.start();
    const init = await rpc('initialize', { protocolVersion: 2 });
    assert.equal((init.result as Record<string, unknown>).protocolVersion, 1);
    assert.deepEqual((init.result as Record<string, unknown>).authMethods, []);

    const created = await rpc('session/new', { cwd: process.cwd() });
    const sessionId = (created.result as Record<string, unknown>).sessionId as string;

    const closed = await rpc('session/close', { sessionId });
    assert.deepEqual(closed.result, {});
    assert.equal(closed.error, undefined);

    // Subsequent prompt on closed session returns Invalid Params (-32602)
    const afterClose = await rpc('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: 'hi' }],
    });
    assert.equal((afterClose.error as { code?: number })?.code, -32602);
  } finally {
    rl.close();
    await server.close();
    await shim.close();
  }
});

test('ACP session/new connects stdio MCP servers (t3-code) and supports namespaced, bare-alias, and deferred t3_* calls', async () => {
  // Tiny in-line Node MCP stdio server mimicking T3 Code's `t3-code` orchestrator MCP.
  const mockStdioScript = `
    const rl = require('node:readline').createInterface({ input: process.stdin, crlfDelay: Infinity });
    rl.on('line', (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      if (msg.id === undefined) return;
      if (msg.method === 'initialize') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 't3-code', version: '1.0.0' } } }) + '\\n');
      } else if (msg.method === 'tools/list') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [
          { name: 'tool_search', description: 'Search deferred T3 tools', annotations: { readOnlyHint: true }, inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } },
          { name: 'tool_call', description: 'Invoke a deferred T3 tool', annotations: { readOnlyHint: false }, inputSchema: { type: 'object', properties: { name: { type: 'string' }, arguments: { type: 'object' } }, required: ['name', 'arguments'] } }
        ] } }) + '\\n');
      } else if (msg.method === 'tools/call') {
        const { name, arguments: args } = msg.params;
        if (name === 'tool_search') {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify({ tools: ['t3_thread_read'], query: args.query, envFlag: process.env.T3_TEST_FLAG }) }] } }) + '\\n');
        } else if (name === 'tool_call') {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify({ invoked: args.name, threadId: args.arguments?.threadId, summary: 'Thread content loaded!' }) }] } }) + '\\n');
        }
      }
    });
  `;

  const shim = await startMockShim(async ({ turnIndex }, emit) => {
    if (turnIndex === 0) {
      // Test all 3 call forms in one batch: namespaced, bare alias, and direct deferred `t3_thread_read`.
      emit({
        type: 'turn.done',
        turnId: 't0',
        fullMarkdown: [
          '<hands_call id="c1">{"tool":"mcp__t3-code__tool_search","args":{"query":"t3_thread_read"}}</hands_call>',
          '<hands_call id="c2">{"tool":"tool_call","args":{"name":"t3_thread_read","arguments":{"threadId":"thr_alias"}}}</hands_call>',
          '<hands_call id="c3">{"tool":"t3_thread_read","args":{"threadId":"thr_direct"}}</hands_call>',
        ].join('\n'),
        captureMethod: 'a11y_tree',
        durationMs: 1,
      });
      return;
    }
    emit({
      type: 'turn.done',
      turnId: 't1',
      fullMarkdown: 'Loaded both threads cleanly.',
      captureMethod: 'a11y_tree',
      durationMs: 1,
    });
  });

  const inStream = new PassThrough();
  const outStream = new PassThrough();
  const logs: string[] = [];
  const server = new AcpServer({
    input: inStream,
    output: outStream,
    shimBaseUrl: shim.url,
    runtimeFactory: createFakeRuntimeFactory(),
    logger: (m) => logs.push(m),
  });

  const pending = new Map<number, (msg: Record<string, unknown>) => void>();
  let nextId = 1;
  const rl = readline.createInterface({ input: outStream, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const msg = JSON.parse(line) as Record<string, unknown>;
    if (msg.id !== undefined) {
      pending.get(Number(msg.id))?.(msg);
      pending.delete(Number(msg.id));
    }
  });
  const rpc = (method: string, params: Record<string, unknown> = {}) =>
    new Promise<Record<string, unknown>>((resolve) => {
      const id = nextId++;
      pending.set(id, resolve);
      inStream.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  try {
    await server.start();
    // Standard ACP v1 stdio entry omits `type` and passes `{ name, command, args, env }`.
    const created = await rpc('session/new', {
      cwd: process.cwd(),
      mcpServers: [
        {
          name: 't3-code',
          command: process.execPath,
          args: ['-e', mockStdioScript],
          env: [{ name: 'T3_TEST_FLAG', value: 'hello_t3' }],
        },
      ],
    });
    const sessionId = (created.result as Record<string, unknown>).sessionId as string;
    assert.ok(logs.some((l) => l.includes('Connected MCP "t3-code"')));

    const promptRes = await rpc('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: 'Read threads thr_alias and thr_direct' }],
    });
    assert.equal((promptRes.result as Record<string, unknown>).stopReason, 'end_turn');

    // Turn 1 preamble advertised t3-code tools
    assert.match(shim.turns[0].text, /mcp__t3-code__tool_search/);
    assert.match(shim.turns[0].text, /mcp__t3-code__tool_call/);

    // Turn 2 received all 3 tool results back from the stdio MCP child process
    const resultsText = shim.turns[1].text;
    assert.match(resultsText, /<hands_result id="c1" tool="mcp__t3-code__tool_search" status="ok">/);
    assert.match(resultsText, /hello_t3/);
    assert.match(resultsText, /<hands_result id="c2" tool="tool_call" status="ok">/);
    assert.match(resultsText, /thr_alias/);
    assert.match(resultsText, /<hands_result id="c3" tool="t3_thread_read" status="ok">/);
    assert.match(resultsText, /thr_direct/);
    assert.match(resultsText, /Thread content loaded!/);

    const closed = await rpc('session/close', { sessionId });
    assert.deepEqual(closed.result, {});
  } finally {
    rl.close();
    await server.close();
    await shim.close();
  }
});

test('ACP initialize advertises sessionCapabilities.resume and session/resume rehydrates an idle thread without re-sending preamble', async () => {
  const shim = await startMockShim(async (_req, emit) => {
    emit({
      type: 'turn.done',
      turnId: 't_resumed',
      fullMarkdown: 'Welcome back!',
      captureMethod: 'a11y_tree',
      durationMs: 1,
    });
  });

  const inStream = new PassThrough();
  const outStream = new PassThrough();
  const server = new AcpServer({
    input: inStream,
    output: outStream,
    shimBaseUrl: shim.url,
    runtimeFactory: createFakeRuntimeFactory(),
  });

  const pending = new Map<number, (msg: Record<string, unknown>) => void>();
  let nextId = 1;
  const rl = readline.createInterface({ input: outStream, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const msg = JSON.parse(line) as Record<string, unknown>;
    if (msg.id !== undefined) {
      pending.get(Number(msg.id))?.(msg);
      pending.delete(Number(msg.id));
    }
  });
  const rpc = (method: string, params: Record<string, unknown> = {}) =>
    new Promise<Record<string, unknown>>((resolve) => {
      const id = nextId++;
      pending.set(id, resolve);
      inStream.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  try {
    await server.start();
    const init = await rpc('initialize', { protocolVersion: 2 });
    const caps = (init.result as { agentCapabilities: Record<string, unknown> }).agentCapabilities;
    assert.deepEqual(caps.sessionCapabilities, { resume: {} });

    const resumed = await rpc('session/resume', {
      sessionId: 's_idle_1234',
      cwd: process.cwd(),
      mcpServers: [],
    });
    assert.equal(resumed.error, undefined);
    assert.ok((resumed.result as Record<string, unknown>).models);
    assert.ok((resumed.result as Record<string, unknown>).modes);

    const promptRes = await rpc('session/prompt', {
      sessionId: 's_idle_1234',
      prompt: [{ type: 'text', text: 'what do you think?' }],
    });
    assert.equal((promptRes.result as Record<string, unknown>).stopReason, 'end_turn');
    assert.equal(shim.turns.length, 1);
    assert.equal(shim.turns[0].text, 'what do you think?');
  } finally {
    rl.close();
    await server.close();
    await shim.close();
  }
});

test('stripRepeatedHarnessBoilerplate trims repeated T3 Code blocks while keeping real payload', () => {
  const repeated = [
    '<t3_code_instructions>',
    'Huge static instructions block... '.repeat(50),
    '</t3_code_instructions>',
    '',
    '<pull_request_linking>Link PRs</pull_request_linking>',
    '',
    'The background delegate finished: report back to the user.',
  ].join('\n');

  assert.equal(
    stripRepeatedHarnessBoilerplate(repeated),
    'The background delegate finished: report back to the user.',
  );

  // If stripping would leave nothing, preserve original prompt intact.
  const onlyBoilerplate = '<t3_code_instructions>only this</t3_code_instructions>';
  assert.equal(stripRepeatedHarnessBoilerplate(onlyBoilerplate), onlyBoilerplate);
});

test('AgentLoop strips repeated boilerplate on Turn 2+ and auto-retries once on retryable EMPTY_RESPONSE', async () => {
  const shim = await startMockShim(async ({ turnIndex }, emit) => {
    if (turnIndex === 0) {
      emit({
        type: 'turn.done',
        turnId: 't0',
        fullMarkdown: 'First turn done.',
        captureMethod: 'a11y_tree',
        durationMs: 1,
      });
      return;
    }
    if (turnIndex === 1) {
      emit({ type: 'turn.started', turnId: 't1' });
      emit({
        type: 'turn.error',
        code: 'EMPTY_RESPONSE',
        message: 'Muse returned to idle without producing a reply after 20000ms',
        retryable: true,
      });
      return;
    }
    emit({ type: 'turn.started', turnId: 't2' });
    emit({ type: 'turn.delta', textDelta: 'Recovered after nudge!', snapshotChars: 22 });
    emit({
      type: 'turn.done',
      turnId: 't2',
      fullMarkdown: 'Recovered after nudge!',
      captureMethod: 'a11y_tree',
      durationMs: 2,
    });
  });

  try {
    const runtime = createFakeRuntimeFactory()({ workspaceRoot: process.cwd() });
    const loop = new AgentLoop({
      shimClient: new ShimClient({ baseUrl: shim.url }),
      runtime,
      museSessionId: 's_nudge',
      museAnchorTag: '[T3:s_nudge]',
      config: { shimBaseUrl: shim.url },
    });

    const first = await loop.run('Turn 1 prompt');
    assert.equal(first.finalText, 'First turn done.');

    const resumedPrompt = [
      '<t3_code_instructions>Repeated 8KB harness rules</t3_code_instructions>',
      '<pull_request_linking>Repeated PR rules</pull_request_linking>',
      'Subagent completed task X. Summarize results.',
    ].join('\n');

    const second = await loop.run(resumedPrompt);
    assert.equal(second.stopReason, 'end_turn');
    assert.equal(second.finalText, 'Recovered after nudge!');
    assert.equal(shim.turns.length, 3);
    assert.equal(shim.turns[1].text, 'Subagent completed task X. Summarize results.');
    assert.equal(shim.turns[2].text, 'Please respond to my previous message above.');
  } finally {
    await shim.close();
  }
});

test('AgentLoop surfaces captured voice clips as inline T3 Code Markdown audio embeds and forwards turn.status', async () => {
  assert.equal(
    formatVoiceClipMarkdown([
      {
        filePath: 'C:\\tmp\\muse-voices\\s1\\clip.m4a',
        mimeType: 'audio/mp4',
        durationLabel: '0:30',
        durationSec: 30,
      },
    ]),
    '![Muse voice (0:30)](C:/tmp/muse-voices/s1/clip.m4a)',
  );

  const shim = await startMockShim(async (_req, emit) => {
    emit({ type: 'turn.started', turnId: 'tv1' });
    emit({ type: 'turn.delta', textDelta: 'Hey there.', snapshotChars: 10 });
    emit({ type: 'turn.status', message: 'Capturing Muse voice message (0:30)...' });
    emit({
      type: 'turn.done',
      turnId: 'tv1',
      fullMarkdown: 'Hey there.',
      captureMethod: 'a11y_tree',
      durationMs: 12,
      voiceClips: [
        {
          filePath: 'C:/tmp/muse-voices/s_voice/clip_0m30s.m4a',
          mimeType: 'audio/mp4',
          durationLabel: '0:30',
          durationSec: 30,
        },
      ],
    });
  });

  try {
    const runtime = createFakeRuntimeFactory()({ workspaceRoot: process.cwd() });
    const streamed: string[] = [];
    const statuses: string[] = [];
    const loop = new AgentLoop({
      shimClient: new ShimClient({ baseUrl: shim.url }),
      runtime,
      museSessionId: 's_voice',
      museAnchorTag: '[T3:s_voice]',
      config: { shimBaseUrl: shim.url },
    });

    const res = await loop.run('Say hi with voice', undefined, {
      onAssistantDelta: (chunk) => streamed.push(chunk),
      onStatus: (msg) => statuses.push(msg),
    });

    assert.equal(res.stopReason, 'end_turn');
    assert.deepEqual(statuses, ['Capturing Muse voice message (0:30)...']);
    const combined = streamed.join('');
    assert.equal(
      combined,
      'Hey there.\n\n![Muse voice (0:30)](C:/tmp/muse-voices/s_voice/clip_0m30s.m4a)',
    );
    assert.equal(res.finalText, combined);
  } finally {
    await shim.close();
  }
});

test('AgentLoop appends Markdown media embeds recovered via clipboard_copy after rendered a11y_tree streaming', async () => {
  const streamedPlain =
    'Preview render ready:\nVerified: 4.000 s, preview_render_002.mp4.';
  const losslessRaw = [
    '*Preview render ready:*',
    '',
    '![Preview render 002](C:/tmp/demo/out/preview_render_002.mp4)',
    '',
    '![002 contact sheet](C:/tmp/demo/out/preview_render_002_contact.png)',
    '',
    'Verified: **4.000 s**, [preview_render_002.mp4](/C:/tmp/demo/out/preview_render_002.mp4).',
  ].join('\n');

  const recovered = extractMissingMarkdownMediaAndLinks(streamedPlain, losslessRaw);
  assert.equal(
    recovered,
    [
      '![Preview render 002](C:/tmp/demo/out/preview_render_002.mp4)',
      '![002 contact sheet](C:/tmp/demo/out/preview_render_002_contact.png)',
    ].join('\n\n'),
  );

  const shim = await startMockShim(async (_req, emit) => {
    emit({ type: 'turn.started', turnId: 'tm1' });
    emit({ type: 'turn.delta', textDelta: streamedPlain, snapshotChars: streamedPlain.length });
    emit({
      type: 'turn.done',
      turnId: 'tm1',
      fullMarkdown: losslessRaw,
      captureMethod: 'clipboard_copy',
      durationMs: 25,
    });
  });

  try {
    const runtime = createFakeRuntimeFactory()({ workspaceRoot: process.cwd() });
    const streamed: string[] = [];
    const loop = new AgentLoop({
      shimClient: new ShimClient({ baseUrl: shim.url }),
      runtime,
      museSessionId: 's_media',
      museAnchorTag: '[T3:s_media]',
      config: { shimBaseUrl: shim.url },
    });

    const res = await loop.run('Show video', undefined, {
      onAssistantDelta: (chunk) => streamed.push(chunk),
    });

    assert.equal(res.stopReason, 'end_turn');
    const out = streamed.join('');
    assert.ok(out.startsWith(streamedPlain));
    assert.ok(
      out.includes(
        '![Preview render 002](C:/tmp/demo/out/preview_render_002.mp4)',
      ),
    );
    assert.ok(
      out.includes(
        '![002 contact sheet](C:/tmp/demo/out/preview_render_002_contact.png)',
      ),
    );
  } finally {
    await shim.close();
  }
});

test('ACP advertises promptCapabilities.image and forwards both ACP image blocks and T3 saved-image paths to muse-shim', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-acp-img-'));
  const savedJpg = path.join(tmpDir, 'sample.jpg');
  fs.writeFileSync(savedJpg, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]));

  // Unit check for extractPromptPayload on both base64 image block and saved-path text.
  const jpgBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
  const extracted = extractPromptPayload([
    { type: 'text', text: `Look at this\n[Attached image "sample.jpg" is saved at: ${savedJpg}]` },
    { type: 'image', mimeType: 'image/jpeg', data: jpgBytes.toString('base64') },
    { type: 'image', mimeType: 'image/png', data: Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64') },
  ]);
  // Identical base64 + savedJpg deduplicate to 1 (preferring savedJpg), plus the distinct PNG = 2 total.
  assert.equal(extracted.attachments.length, 2);
  assert.equal(extracted.attachments[0]?.localPath, savedJpg);
  assert.equal(extracted.attachments[1]?.mimeType, 'image/png');
  assert.equal(extracted.tempFiles.length, 1);
  for (const tf of extracted.tempFiles) {
    assert.ok(fs.existsSync(tf));
    fs.unlinkSync(tf);
  }

  const shim = await startMockShim(async (_req, emit) => {
    emit({
      type: 'turn.done',
      turnId: 't_img',
      fullMarkdown: 'Got the image!',
      captureMethod: 'a11y_tree',
      durationMs: 5,
    });
  });

  const inStream = new PassThrough();
  const outStream = new PassThrough();
  const server = new AcpServer({
    input: inStream,
    output: outStream,
    shimBaseUrl: shim.url,
    runtimeFactory: createFakeRuntimeFactory(),
  });

  const pending = new Map<number, (msg: Record<string, unknown>) => void>();
  let nextId = 1;
  const rl = readline.createInterface({ input: outStream, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const msg = JSON.parse(line) as Record<string, unknown>;
    if (msg.id !== undefined) {
      pending.get(Number(msg.id))?.(msg);
      pending.delete(Number(msg.id));
    }
  });
  const rpc = (method: string, params: Record<string, unknown> = {}) =>
    new Promise<Record<string, unknown>>((resolve) => {
      const id = nextId++;
      pending.set(id, resolve);
      inStream.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  try {
    await server.start();
    const init = await rpc('initialize', { protocolVersion: 1 });
    const caps = (init.result as { agentCapabilities: { promptCapabilities: { image: boolean } } })
      .agentCapabilities;
    assert.equal(caps.promptCapabilities.image, true);

    const created = await rpc('session/new', { cwd: process.cwd() });
    const sessionId = (created.result as { sessionId: string }).sessionId;

    const promptRes = await rpc('session/prompt', {
      sessionId,
      prompt: [
        { type: 'text', text: `[Attached image "sample.jpg" is saved at: ${savedJpg}]\nDescribe this image.` },
      ],
    });
    assert.equal((promptRes.result as { stopReason: string }).stopReason, 'end_turn');
    assert.equal(shim.turns.length, 1);
    assert.equal(shim.turns[0]?.attachments?.length, 1);
    assert.equal(shim.turns[0]?.attachments?.[0]?.localPath, savedJpg);
    assert.equal(shim.turns[0]?.attachments?.[0]?.mimeType, 'image/jpeg');
  } finally {
    rl.close();
    await server.close();
    await shim.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('ShimClient retries transient fetch failures once and surfaces actionable offline diagnostics', async () => {
  let attempts = 0;
  const recoveringFetch: typeof fetch = async () => {
    attempts++;
    if (attempts === 1) {
      const err = new TypeError('fetch failed');
      (err as { cause?: unknown }).cause = { code: 'ECONNREFUSED', message: 'connect ECONNREFUSED 127.0.0.1:7420' };
      throw err;
    }
    return new Response(
      JSON.stringify({
        ok: true,
        serial: 'emulator-5554',
        driverMode: 'a11y-bridge',
        packageName: 'com.facebook.aura',
        appVersionCode: 1062601612,
        screenState: 'READY',
        activeSessionId: null,
        queueDepth: 0,
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  };

  const recoveringClient = new ShimClient({
    baseUrl: 'http://127.0.0.1:7420',
    fetchImpl: recoveringFetch,
    connectRetryDelayMs: 5,
  });
  const health = await recoveringClient.health();
  assert.equal(health.ok, true);
  assert.equal(attempts, 2);

  const failingFetch: typeof fetch = async () => {
    const err = new TypeError('fetch failed');
    (err as { cause?: unknown }).cause = { code: 'ECONNREFUSED', message: 'connect ECONNREFUSED 127.0.0.1:7420' };
    throw err;
  };
  const offlineClient = new ShimClient({
    baseUrl: 'http://127.0.0.1:7420',
    fetchImpl: failingFetch,
    connectRetryDelayMs: 5,
  });
  await assert.rejects(
    () => offlineClient.health(),
    (err: unknown) => {
      assert.ok(err instanceof ShimClientError);
      assert.equal(err.status, 0);
      assert.match(err.message, /Cannot reach muse-shim at http:\/\/127\.0\.0\.1:7420/);
      assert.match(err.message, /ECONNREFUSED/);
      assert.match(err.message, /Muse Hands Studio/);
      return true;
    },
  );

  // Verify HTTP 404 on /sessions/:id/turn transparently re-registers the session and retries once.
  const calls: string[] = [];
  let created = false;
  const rehydratingFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    calls.push(`${method} ${url}`);
    if (method === 'POST' && url.endsWith('/sessions')) {
      created = true;
      return new Response(
        JSON.stringify({
          sessionId: 's_rehydrate',
          museAnchorTag: '[T3:s_rehydrate]',
          createdAt: new Date().toISOString(),
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (method === 'POST' && url.endsWith('/sessions/s_rehydrate/turn')) {
      if (!created) {
        return new Response(JSON.stringify({ error: 'Unknown session: s_rehydrate' }), {
          status: 404,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      const sse = `event: turn.done\ndata: ${JSON.stringify({
        type: 'turn.done',
        turnId: 't_ok',
        fullMarkdown: 'Recovered session!',
        captureMethod: 'a11y_tree',
        durationMs: 5,
      })}\n\n`;
      return new Response(sse, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    }
    return new Response('not found', { status: 404 });
  };

  const rehydratingClient = new ShimClient({
    baseUrl: 'http://127.0.0.1:7420',
    fetchImpl: rehydratingFetch,
    connectRetryDelayMs: 5,
  });
  const recoveredEvents: TurnStreamEvent[] = [];
  for await (const ev of rehydratingClient.submitTurn('s_rehydrate', { text: 'hi' })) {
    recoveredEvents.push(ev);
  }
  assert.equal(recoveredEvents.length, 1);
  assert.equal(recoveredEvents[0]?.type, 'turn.done');
  assert.deepEqual(calls, [
    'POST http://127.0.0.1:7420/sessions/s_rehydrate/turn',
    'POST http://127.0.0.1:7420/sessions',
    'POST http://127.0.0.1:7420/sessions/s_rehydrate/turn',
  ]);
});
