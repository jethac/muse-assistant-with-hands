import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import type { TurnStreamEvent } from '@muse-hands/shared';
import { createOpenAiProxyServer } from './server.js';
import {
  buildMusePrompt,
  parseMuseReplyToOpenAi,
  type OpenAiChatCompletionChunk,
  type OpenAiChatCompletionResponse,
} from './translator.js';

interface MockShimTurn {
  deltas: string[];
  fullMarkdown: string;
  error?: { code: string; message: string };
}

async function startMockShim(
  getTurn: (promptText: string, sessionId: string) => MockShimTurn,
): Promise<{
  url: string;
  prompts: Array<{ sessionId: string; text: string }>;
  close: () => Promise<void>;
}> {
  const prompts: Array<{ sessionId: string; text: string }> = [];

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');

      if (req.method === 'POST' && url.pathname === '/sessions') {
        const body = JSON.parse(raw) as { sessionId: string };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            sessionId: body.sessionId,
            museAnchorTag: `[T3:${body.sessionId.slice(0, 8)}]`,
            createdAt: '2026-12-20T00:00:00.000Z',
          }),
        );
        return;
      }

      const turnMatch = /^\/sessions\/([^/]+)\/turn$/.exec(url.pathname);
      if (req.method === 'POST' && turnMatch) {
        const sessionId = decodeURIComponent(turnMatch[1]);
        const body = JSON.parse(raw) as { text: string };
        prompts.push({ sessionId, text: body.text });
        const plan = getTurn(body.text, sessionId);

        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        });

        const send = (ev: TurnStreamEvent): void => {
          res.write(`data: ${JSON.stringify(ev)}\n\n`);
        };

        send({ type: 'turn.started', turnId: 't_1' });
        let snapshotChars = 0;
        for (const delta of plan.deltas) {
          snapshotChars += delta.length;
          send({ type: 'turn.delta', textDelta: delta, snapshotChars });
        }

        if (plan.error) {
          send({
            type: 'turn.error',
            code: plan.error.code,
            message: plan.error.message,
            retryable: false,
          });
        } else {
          send({
            type: 'turn.done',
            turnId: 't_1',
            fullMarkdown: plan.fullMarkdown,
            captureMethod: 'clipboard_copy',
            durationMs: 42,
          });
        }

        res.end();
        return;
      }

      if (req.method === 'POST' && /^\/sessions\/[^/]+\/cancel$/.test(url.pathname)) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      res.writeHead(404);
      res.end('not found');
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    prompts,
    close: () => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  };
}

function parseOpenAiSse(text: string): {
  chunks: OpenAiChatCompletionChunk[];
  sawDone: boolean;
} {
  const chunks: OpenAiChatCompletionChunk[] = [];
  let sawDone = false;
  for (const block of text.split(/\r?\n\r?\n/)) {
    for (const line of block.split(/\r?\n/)) {
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data === '[DONE]') {
        sawDone = true;
      } else if (data) {
        chunks.push(JSON.parse(data) as OpenAiChatCompletionChunk);
      }
    }
  }
  return { chunks, sawDone };
}

test('translator builds prompts with tool protocol and parses <hands_call> replies', () => {
  const prompt = buildMusePrompt({
    messages: [
      { role: 'system', content: 'Be concise.' },
      { role: 'user', content: 'Read README.md' },
      {
        role: 'assistant',
        content: 'Checking.',
        tool_calls: [
          {
            id: 'c1',
            type: 'function',
            function: { name: 'fs_read', arguments: '{"path":"README.md"}' },
          },
        ],
      },
      { role: 'tool', tool_call_id: 'c1', name: 'fs_read', content: '# Hello' },
    ],
    tools: [
      {
        type: 'function',
        function: {
          name: 'fs_read',
          description: 'Read a file',
          parameters: { type: 'object', properties: { path: { type: 'string' } } },
        },
      },
    ],
    tool_choice: 'auto',
  });

  assert.match(prompt, /\[SYSTEM\]\nBe concise\.\n\[\/SYSTEM\]/);
  assert.match(prompt, /\[TOOL CALLING PROTOCOL\]/);
  assert.match(prompt, /"name":"fs_read"/);
  assert.match(prompt, /<hands_result id="c1" tool="fs_read" status="ok">/);

  const toolReply = parseMuseReplyToOpenAi(
    'Let me inspect.\n```xml\n<hands_call id="call_9">\n{"tool":"fs_read","args":{"path":"a.ts"}}\n</hands_call>\n```',
  );
  assert.equal(toolReply.finishReason, 'tool_calls');
  assert.equal(toolReply.content, 'Let me inspect.');
  assert.deepEqual(toolReply.toolCalls, [
    {
      id: 'call_9',
      type: 'function',
      function: { name: 'fs_read', arguments: '{"path":"a.ts"}' },
    },
  ]);

  const plainReply = parseMuseReplyToOpenAi('All done.');
  assert.equal(plainReply.finishReason, 'stop');
  assert.equal(plainReply.content, 'All done.');
  assert.equal(plainReply.toolCalls.length, 0);

  const malformed = parseMuseReplyToOpenAi('<hands_call id="bad">{oops}</hands_call>');
  assert.equal(malformed.finishReason, 'stop');
  assert.match(malformed.content ?? '', /\{oops\}/);
});

test('openai-proxy serves /health, /v1/models, and non-streaming chat/tool completions', async () => {
  const shim = await startMockShim((promptText) => {
    if (promptText.includes('TOOL CALLING PROTOCOL')) {
      const md =
        'Reading config.\n<hands_call id="c_cfg">\n{"tool":"get_weather","args":{"city":"Perth"}}\n</hands_call>';
      return { deltas: [md], fullMarkdown: md };
    }
    return { deltas: ['Hello ', 'world!'], fullMarkdown: 'Hello world!' };
  });

  const proxy = createOpenAiProxyServer({ port: 0, shimUrl: shim.url });
  const info = await proxy.start();

  try {
    const health = (await (await fetch(`${info.url}/health`)).json()) as {
      ok: boolean;
      model: string;
    };
    assert.equal(health.ok, true);
    assert.equal(health.model, 'meta-muse-spark');

    const models = (await (await fetch(`${info.url}/v1/models`)).json()) as {
      object: string;
      data: Array<{ id: string }>;
    };
    assert.equal(models.object, 'list');
    assert.equal(models.data[0].id, 'meta-muse-spark');

    // Non-streaming plain chat
    const chatRes = await fetch(`${info.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'meta-muse-spark',
        messages: [{ role: 'user', content: 'Say hi' }],
      }),
    });
    assert.equal(chatRes.status, 200);
    const chatBody = (await chatRes.json()) as OpenAiChatCompletionResponse;
    assert.equal(chatBody.object, 'chat.completion');
    assert.equal(chatBody.choices[0].finish_reason, 'stop');
    assert.equal(chatBody.choices[0].message.content, 'Hello world!');
    assert.equal(chatBody.choices[0].message.tool_calls, undefined);

    // Non-streaming tool_calls
    const toolRes = await fetch(`${info.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'meta-muse-spark',
        messages: [{ role: 'user', content: 'Weather in Perth?' }],
        tools: [
          {
            type: 'function',
            function: {
              name: 'get_weather',
              description: 'Get weather by city',
              parameters: {
                type: 'object',
                properties: { city: { type: 'string' } },
                required: ['city'],
              },
            },
          },
        ],
      }),
    });
    assert.equal(toolRes.status, 200);
    const toolBody = (await toolRes.json()) as OpenAiChatCompletionResponse;
    assert.equal(toolBody.choices[0].finish_reason, 'tool_calls');
    assert.equal(toolBody.choices[0].message.content, 'Reading config.');
    assert.deepEqual(toolBody.choices[0].message.tool_calls, [
      {
        id: 'c_cfg',
        type: 'function',
        function: { name: 'get_weather', arguments: '{"city":"Perth"}' },
      },
    ]);
  } finally {
    await proxy.close();
    await shim.close();
  }
});

test('openai-proxy streams SSE chunks for plain chat and suppresses raw XML for tool_calls', async () => {
  const shim = await startMockShim((promptText) => {
    if (promptText.includes('TOOL CALLING PROTOCOL')) {
      const full =
        'Let me check.\n<hands_call id="tc1">\n{"tool":"fs_read","args":{"path":"package.json"}}\n</hands_call>';
      return {
        deltas: [
          'Let me ',
          'check.\n<han',
          'ds_call id="tc1">\n{"tool":"fs_read","args":{"path":"package.json"}}\n</hands_call>',
        ],
        fullMarkdown: full,
      };
    }
    return {
      deltas: ['Part 1 ', 'Part 2'],
      fullMarkdown: 'Part 1 Part 2',
    };
  });

  const proxy = createOpenAiProxyServer({ port: 0, shimUrl: shim.url });
  const info = await proxy.start();

  try {
    // Plain streaming chat
    const chatRes = await fetch(`${info.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        stream: true,
        messages: [{ role: 'user', content: 'Stream please' }],
      }),
    });
    assert.equal(chatRes.status, 200);
    assert.match(chatRes.headers.get('content-type') ?? '', /text\/event-stream/);
    const plainSse = parseOpenAiSse(await chatRes.text());
    assert.equal(plainSse.sawDone, true);
    assert.equal(plainSse.chunks[0].choices[0].delta.role, 'assistant');
    const combinedContent = plainSse.chunks.map((c) => c.choices[0].delta.content ?? '').join('');
    assert.equal(combinedContent, 'Part 1 Part 2');
    assert.equal(plainSse.chunks[plainSse.chunks.length - 1].choices[0].finish_reason, 'stop');

    // Tool-calling streaming chat
    const toolRes = await fetch(`${info.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        stream: true,
        messages: [{ role: 'user', content: 'Read package.json' }],
        tools: [
          {
            type: 'function',
            function: { name: 'fs_read', parameters: { type: 'object' } },
          },
        ],
      }),
    });
    assert.equal(toolRes.status, 200);
    const toolSse = parseOpenAiSse(await toolRes.text());
    assert.equal(toolSse.sawDone, true);

    const streamedText = toolSse.chunks.map((c) => c.choices[0].delta.content ?? '').join('');
    assert.equal(streamedText.includes('<hands_call'), false);
    assert.match(streamedText, /Let me check\./);

    const toolDeltaChunk = toolSse.chunks.find(
      (c) => Array.isArray(c.choices[0].delta.tool_calls) && c.choices[0].delta.tool_calls.length > 0,
    );
    assert.ok(toolDeltaChunk);
    assert.deepEqual(toolDeltaChunk.choices[0].delta.tool_calls, [
      {
        index: 0,
        id: 'tc1',
        type: 'function',
        function: { name: 'fs_read', arguments: '{"path":"package.json"}' },
      },
    ]);
    assert.equal(toolSse.chunks[toolSse.chunks.length - 1].choices[0].finish_reason, 'tool_calls');
  } finally {
    await proxy.close();
    await shim.close();
  }
});

test('openai-proxy handles auth rejection, invalid payloads, and upstream turn errors', async () => {
  const shim = await startMockShim(() => ({
    deltas: [],
    fullMarkdown: '',
    error: { code: 'SELECTOR_DRIFT', message: 'Composer not found' },
  }));

  const proxy = createOpenAiProxyServer({
    port: 0,
    shimUrl: shim.url,
    authToken: 'proxy-secret',
  });
  const info = await proxy.start();

  try {
    const unauth = await fetch(`${info.url}/v1/models`);
    assert.equal(unauth.status, 401);

    const badReq = await fetch(`${info.url}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer proxy-secret',
      },
      body: JSON.stringify({ messages: [] }),
    });
    assert.equal(badReq.status, 400);

    const upstreamErr = await fetch(`${info.url}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer proxy-secret',
      },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(upstreamErr.status, 502);
    const errBody = (await upstreamErr.json()) as { error: { code: string; message: string } };
    assert.equal(errBody.error.code, 'SELECTOR_DRIFT');
  } finally {
    await proxy.close();
    await shim.close();
  }
});
