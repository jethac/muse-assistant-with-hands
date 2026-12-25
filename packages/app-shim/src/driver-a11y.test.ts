import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket } from 'ws';
import type { JsonRpcRequest, UiNode } from '@muse-hands/shared';
import { A11yBridgeDriver } from './driver-a11y.js';

describe('A11yBridgeDriver (JSON-RPC 2.0 over WebSocket)', () => {
  let wss: WebSocketServer;
  let port = 0;
  let clipboard = '';
  const actions: Array<{ nodeId: string; action: string; text?: string }> = [];
  let subscribedSocket: WebSocket | null = null;

  const sampleTree: UiNode = {
    id: 'n0',
    className: 'android.widget.FrameLayout',
    clickable: false,
    editable: false,
    scrollable: false,
    bounds: { left: 0, top: 0, right: 1080, bottom: 2400 },
    children: [
      {
        id: 'n_composer',
        className: 'android.widget.EditText',
        clickable: true,
        editable: true,
        scrollable: false,
        bounds: { left: 40, top: 2100, right: 900, bottom: 2260 },
        children: [],
      },
      {
        id: 'n_send',
        className: 'android.widget.ImageButton',
        contentDesc: 'Send message',
        clickable: true,
        editable: false,
        scrollable: false,
        bounds: { left: 920, top: 2100, right: 1040, bottom: 2260 },
        children: [],
      },
    ],
  };

  before(async () => {
    wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await new Promise<void>((resolve) => wss.once('listening', resolve));
    port = (wss.address() as AddressInfo).port;

    wss.on('connection', (ws) => {
      ws.on('message', (raw) => {
        const req = JSON.parse(raw.toString('utf8')) as JsonRpcRequest<Record<string, unknown>>;
        const reply = (result: unknown): void => {
          ws.send(JSON.stringify({ jsonrpc: '2.0', id: req.id, result }));
        };

        switch (req.method) {
          case 'ping':
            reply({ ok: true, service: 'muse-a11y-bridge', version: '0.1.0' });
            break;
          case 'screen.state':
            reply({
              screenState: 'READY',
              packageName: 'com.facebook.aura',
              activity: 'com.facebook.aura.MainActivity',
            });
            break;
          case 'tree.snapshot':
            reply({ root: sampleTree });
            break;
          case 'node.action':
            actions.push({
              nodeId: String(req.params?.nodeId ?? ''),
              action: String(req.params?.action ?? ''),
              text: typeof req.params?.text === 'string' ? req.params.text : undefined,
            });
            reply({ ok: true });
            break;
          case 'clipboard.set':
            clipboard = String(req.params?.text ?? '');
            reply({ ok: true });
            break;
          case 'clipboard.get':
            reply({ text: clipboard });
            break;
          case 'stream.subscribe':
            subscribedSocket = ws;
            reply({ subscribed: true });
            setTimeout(() => {
              if (subscribedSocket === ws) {
                ws.send(
                  JSON.stringify({
                    jsonrpc: '2.0',
                    method: 'stream.delta',
                    params: { text: 'Hello ' },
                  }),
                );
                ws.send(
                  JSON.stringify({
                    jsonrpc: '2.0',
                    method: 'stream.delta',
                    params: { text: 'Hello world!' },
                  }),
                );
              }
            }, 20);
            break;
          case 'stream.unsubscribe':
            subscribedSocket = null;
            reply({ subscribed: false });
            break;
          default:
            ws.send(
              JSON.stringify({
                jsonrpc: '2.0',
                id: req.id,
                error: { code: -32601, message: `Unknown method: ${req.method}` },
              }),
            );
        }
      });
    });
  });

  after(async () => {
    await new Promise<void>((resolve) => wss.close(() => resolve()));
  });

  it('executes full RPC lifecycle and receives stream.delta notifications', async () => {
    const driver = new A11yBridgeDriver({
      wsUrl: `ws://127.0.0.1:${port}`,
      skipAdbForward: true,
    });

    await driver.connect('emulator-5554');
    assert.equal(driver.mode, 'a11y-bridge');
    assert.equal(await driver.detectScreenState(), 'READY');

    const fg = await driver.getForegroundApp();
    assert.equal(fg.packageName, 'com.facebook.aura');

    const tree = await driver.dumpTree();
    const composer = tree.children[0]!;
    const sendBtn = tree.children[1]!;

    await driver.setTextOrPaste(composer, 'test ```ts\nconst x = 1;\n```');
    assert.equal(clipboard, 'test ```ts\nconst x = 1;\n```');
    assert.equal(await driver.readClipboard(), 'test ```ts\nconst x = 1;\n```');

    await driver.click(sendBtn);
    assert.ok(actions.some((a) => a.nodeId === 'n_composer' && a.action === 'paste'));
    assert.ok(actions.some((a) => a.nodeId === 'n_send' && a.action === 'click'));

    const snapshots: string[] = [];
    const ctrl = new AbortController();
    const watch = driver.watchTextDeltas([], (s) => {
      snapshots.push(s);
      if (s === 'Hello world!') ctrl.abort();
    }, ctrl.signal);
    await watch;

    assert.deepEqual(snapshots, ['Hello ', 'Hello world!']);
    await driver.disconnect();
  });
});
