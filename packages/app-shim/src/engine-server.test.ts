import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type {
  DriverMode,
  ScreenState,
  SelectorChain,
  TurnStreamEvent,
  UiNode,
} from '@muse-hands/shared';
import type { EmulatorDriver } from './driver.js';
import {
  computeDelta,
  DEFAULT_LARGE_PAYLOAD_BYTES,
  effectiveStabilizeWindowMs,
  isLikelyIncompleteStreamSnapshot,
  isNonProseAssistantWidget,
  ShimEngine,
  truncatePayloadToByteBudget,
} from './engine.js';
import {
  extractAudioWidgetInfo,
  parseDurationSeconds,
} from './voice-capture.js';
import {
  findCopyMenuNode,
  findLongPressTarget,
  hasContextMenuOpen,
  isCompatibleCopiedMarkdown,
} from './longpress-copy.js';
import {
  countUploadedAttachmentPreviews,
  findPhotoPickerConfirmNode,
  findPhotoPickerTiles,
  findSafePhotoPickerTiles,
  isPhotoTileSelected,
  parseSelectedCount,
} from './media-attach.js';
import { findNodeByChain, loadSelectorRegistry } from './selectors.js';
import { createShimServer } from './server.js';

class MockEmulatorDriver implements EmulatorDriver {
  readonly mode: DriverMode = 'a11y-bridge';
  screenState: ScreenState = 'READY';
  assistantText = '';
  isGenerating = false;
  hasCopyButton = true;
  clipboardText = '';
  pastedTexts: string[] = [];
  pushedAttachments: Array<{ localPath: string; remoteFilename: string }> = [];
  clickedNodeIds: string[] = [];
  onSend?: (text: string) => void;
  onStop?: () => void;

  async connect(): Promise<void> {}
  async disconnect(): Promise<void> {}

  async getForegroundApp() {
    return {
      packageName: 'com.facebook.aura',
      activity: 'com.facebook.aura.MainActivity',
      versionCode: 481000,
    };
  }

  async detectScreenState(): Promise<ScreenState> {
    return this.screenState;
  }

  async dumpTree(): Promise<UiNode> {
    const children: UiNode[] = [];
    if (this.screenState === 'LOGIN_REQUIRED') {
      children.push({
        id: 'login_txt',
        className: 'android.widget.TextView',
        text: 'Log in to continue with Meta',
        clickable: false,
        editable: false,
        scrollable: false,
        bounds: { left: 100, top: 800, right: 980, bottom: 900 },
        children: [],
      });
    } else if (this.screenState === 'SENTINEL_PENDING') {
      children.push({
        id: 'sentinel_txt',
        className: 'android.widget.TextView',
        text: 'Sentinel permission required: allow Muse',
        clickable: false,
        editable: false,
        scrollable: false,
        bounds: { left: 100, top: 800, right: 980, bottom: 900 },
        children: [],
      });
    } else {
      if (this.assistantText) {
        children.push({
          id: 'assistant_msg',
          className: 'android.widget.TextView',
          resourceId: 'com.facebook.aura:id/assistant_message',
          text: this.assistantText,
          clickable: false,
          editable: false,
          scrollable: false,
          bounds: { left: 40, top: 400, right: 1000, bottom: 1200 },
          children: [],
        });
      }
      if (!this.isGenerating && this.hasCopyButton && this.assistantText) {
        children.push({
          id: 'copy_last',
          className: 'android.widget.ImageButton',
          contentDesc: 'Copy message',
          clickable: true,
          editable: false,
          scrollable: false,
          bounds: { left: 820, top: 1220, right: 920, bottom: 1300 },
          children: [],
        });
      }
      children.push({
        id: 'composer',
        className: 'android.widget.EditText',
        clickable: true,
        editable: true,
        scrollable: false,
        bounds: { left: 40, top: 2100, right: 900, bottom: 2260 },
        children: [],
      });
      if (this.isGenerating) {
        children.push({
          id: 'stop_btn',
          className: 'android.widget.ImageButton',
          contentDesc: 'Stop generating',
          clickable: true,
          editable: false,
          scrollable: false,
          bounds: { left: 920, top: 2100, right: 1040, bottom: 2260 },
          children: [],
        });
      } else {
        children.push({
          id: 'send_btn',
          className: 'android.widget.ImageButton',
          contentDesc: 'Send message',
          clickable: true,
          editable: false,
          scrollable: false,
          bounds: { left: 920, top: 2100, right: 1040, bottom: 2260 },
          children: [],
        });
      }
    }

    return {
      id: 'root',
      className: 'android.widget.FrameLayout',
      clickable: false,
      editable: false,
      scrollable: false,
      bounds: { left: 0, top: 0, right: 1080, bottom: 2400 },
      children,
    };
  }

  async findNode(chain: SelectorChain): Promise<UiNode | null> {
    return findNodeByChain(await this.dumpTree(), chain);
  }

  async click(node: UiNode): Promise<void> {
    this.clickedNodeIds.push(node.id);
    if (node.id === 'send_btn') {
      const last = this.pastedTexts[this.pastedTexts.length - 1] ?? '';
      this.onSend?.(last);
    } else if (node.id === 'stop_btn') {
      this.isGenerating = false;
      this.onStop?.();
    }
  }

  async setTextOrPaste(_node: UiNode, text: string): Promise<void> {
    this.pastedTexts.push(text);
  }

  async readClipboard(): Promise<string> {
    return this.clipboardText;
  }

  async watchTextDeltas(
    _containerChain: SelectorChain,
    onSnapshot: (text: string) => void,
    signal: AbortSignal,
  ): Promise<void> {
    let last = '';
    while (!signal.aborted) {
      if (this.assistantText && this.assistantText !== last) {
        last = this.assistantText;
        onSnapshot(last);
      }
      await new Promise((r) => setTimeout(r, 15));
    }
  }

  async pushAttachment(localPath: string, remoteFilename: string): Promise<string> {
    this.pushedAttachments.push({ localPath, remoteFilename });
    return `/sdcard/Download/muse_bridge/${remoteFilename}`;
  }

  async pullFile(): Promise<void> {}

  async screenshot(): Promise<Buffer> {
    return Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  }
}

function createFastEngine(driver: MockEmulatorDriver, scrcpyCalls: string[]) {
  return new ShimEngine({
    driver,
    selectorRegistry: loadSelectorRegistry(),
    stabilizeMs: 60,
    pollIntervalMs: 20,
    submitTimeoutMs: 500,
    humanPollIntervalMs: 25,
    copySettleMs: 10,
    launchScrcpyFn: (serial) => {
      scrcpyCalls.push(serial);
      return { launched: true, pid: 4242 };
    },
  });
}

describe('ShimEngine state machine', () => {
  it('streams deltas and performs lossless clipboard copy capture', async () => {
    const driver = new MockEmulatorDriver();
    const scrcpyCalls: string[] = [];
    const engine = createFastEngine(driver, scrcpyCalls);

    driver.onSend = () => {
      driver.isGenerating = true;
      setTimeout(() => {
        driver.assistantText = 'Thinking';
      }, 15);
      setTimeout(() => {
        driver.assistantText = 'Thinking complete';
        driver.clipboardText = '```ts\nconsole.log("lossless")\n```';
        driver.isGenerating = false;
      }, 60);
    };

    const sess = await engine.createSession({ sessionId: 's_alpha' });
    assert.equal(sess.museAnchorTag, '[T3:s_alpha]');

    const events: TurnStreamEvent[] = [];
    await engine.submitTurn('s_alpha', { text: 'Hello Muse' }, (e) =>
      events.push(e),
    );

    assert.ok(driver.pastedTexts[0]?.startsWith('[T3:s_alpha] Hello Muse'));
    assert.ok(events.some((e) => e.type === 'turn.started'));
    assert.ok(events.some((e) => e.type === 'turn.delta'));

    const done = events.find((e) => e.type === 'turn.done');
    assert.ok(done && done.type === 'turn.done');
    assert.equal(done.captureMethod, 'clipboard_copy');
    assert.equal(done.fullMarkdown, '```ts\nconsole.log("lossless")\n```');
  });

  it('falls back to a11y_tree when copy button is absent', async () => {
    const driver = new MockEmulatorDriver();
    driver.hasCopyButton = false;
    const engine = createFastEngine(driver, []);

    driver.onSend = () => {
      driver.isGenerating = true;
      setTimeout(() => {
        driver.assistantText = 'Fallback reply text';
        driver.isGenerating = false;
      }, 25);
    };

    await engine.createSession({ sessionId: 's_fallback' });
    const events: TurnStreamEvent[] = [];
    await engine.submitTurn('s_fallback', { text: 'Hi' }, (e) => events.push(e));

    const done = events.find((e) => e.type === 'turn.done');
    assert.ok(done && done.type === 'turn.done');
    assert.equal(done.captureMethod, 'a11y_tree');
    assert.equal(done.fullMarkdown, 'Fallback reply text');
  });

  it('sends a 12 KB prompt inline intact without faking a turn_N.txt attachment', async () => {
    assert.equal(DEFAULT_LARGE_PAYLOAD_BYTES, 64 * 1024);
    const driver = new MockEmulatorDriver();
    const engine = createFastEngine(driver, []);

    driver.onSend = () => {
      driver.isGenerating = true;
      setTimeout(() => {
        driver.assistantText = 'BETA_2';
        driver.clipboardText = 'BETA_2';
        driver.isGenerating = false;
      }, 25);
    };

    await engine.createSession({ sessionId: 's_big' });
    const bigText = `${'A'.repeat(12_000)}\nReply with BETA_2.`;
    const events: TurnStreamEvent[] = [];
    await engine.submitTurn('s_big', { text: bigText }, (e) => events.push(e));

    assert.equal(driver.pushedAttachments.length, 0);
    assert.ok((driver.pastedTexts[0] ?? '').includes(bigText));
    assert.doesNotMatch(driver.pastedTexts[0] ?? '', /See attached turn_\d+\.txt/);
    const done = events.find((e) => e.type === 'turn.done');
    assert.ok(done && done.type === 'turn.done');
    assert.equal(done.fullMarkdown, 'BETA_2');
  });

  it('truncates oversized (>largePayloadBytes) prompts inline cleanly while keeping explicit attachments separate', async () => {
    const driver = new MockEmulatorDriver();
    const engine = new ShimEngine({
      driver,
      selectorRegistry: loadSelectorRegistry(),
      largePayloadBytes: 512,
      stabilizeMs: 60,
      pollIntervalMs: 20,
      submitTimeoutMs: 500,
      humanPollIntervalMs: 25,
      copySettleMs: 10,
    });

    driver.onSend = () => {
      driver.isGenerating = true;
      setTimeout(() => {
        driver.assistantText = 'Received truncated prompt';
        driver.clipboardText = 'Received truncated prompt';
        driver.isGenerating = false;
      }, 25);
    };

    await engine.createSession({ sessionId: 's_huge' });
    const hugeText = `HEAD_MARKER ${'X'.repeat(2_000)} TAIL_INSTRUCTION`;
    const events: TurnStreamEvent[] = [];
    await engine.submitTurn(
      's_huge',
      {
        text: hugeText,
        attachments: [{ localPath: '/tmp/real_image.png', mimeType: 'image/png', displayName: 'real_image.png' }],
      },
      (e) => events.push(e),
    );

    // Only explicit req.attachments are pushed, never fake turn_N.txt text spills.
    assert.equal(driver.pushedAttachments.length, 1);
    assert.equal(driver.pushedAttachments[0]?.remoteFilename, 'real_image.png');

    const pasted = driver.pastedTexts[0] ?? '';
    assert.ok(Buffer.byteLength(pasted, 'utf8') <= 512);
    assert.ok(pasted.startsWith('[T3:s_huge] HEAD_MARKER'));
    assert.match(pasted, /\[TRUNCATED: \d+ chars omitted\]/);
    assert.ok(pasted.endsWith('TAIL_INSTRUCTION'));
    assert.doesNotMatch(pasted, /See attached turn_\d+\.txt/);
    assert.ok(events.some((e) => e.type === 'turn.done'));
  });

  it('never leaks previous turn reply ("READY_OK") into Turn 2 deltas or turn.done across UI re-layout/scroll', async () => {
    const scrcpyCalls: string[] = [];
    const pastedTexts: string[] = [];
    let currentBubbles: string[] = [];
    let currentUserPrompts: string[] = [];
    let isGenerating = false;
    let clipboardText = '';
    let noisyDeltaListener: ((text: string) => void) | null = null;
    let copyClicks = 0;

    const hatchDriver: EmulatorDriver = {
      mode: 'a11y-bridge',
      async connect() {},
      async disconnect() {},
      async getForegroundApp() {
        return {
          packageName: 'com.facebook.aura',
          activity: 'com.facebook.aura.MainActivity',
          versionCode: 1062601612,
        };
      },
      async detectScreenState() {
        return 'READY';
      },
      async dumpTree(): Promise<UiNode> {
        const chatChildren: UiNode[] = [];
        const maxLen = Math.max(currentUserPrompts.length, currentBubbles.length);
        for (let i = 0; i < maxLen; i++) {
          if (i < currentUserPrompts.length) {
            chatChildren.push({
              id: `user_${i}`,
              className: 'android.view.View',
              resourceId: 'hatch-message-user',
              text: currentUserPrompts[i],
              clickable: false,
              editable: false,
              scrollable: false,
              bounds: { left: 40, top: 200 + i * 300, right: 1000, bottom: 320 + i * 300 },
              children: [],
            });
          }
          if (i < currentBubbles.length) {
            chatChildren.push({
              id: `asst_${i}`,
              className: 'android.view.View',
              resourceId: 'hatch-message-assistant',
              text: currentBubbles[i],
              clickable: false,
              editable: false,
              scrollable: false,
              bounds: { left: 40, top: 340 + i * 300, right: 1000, bottom: 480 + i * 300 },
              children: [],
            });
            if (!isGenerating || i < currentBubbles.length - 1) {
              chatChildren.push({
                id: `copy_${i}`,
                className: 'android.widget.Button',
                contentDesc: 'Copy message',
                clickable: true,
                editable: false,
                scrollable: false,
                bounds: { left: 820, top: 490 + i * 300, right: 920, bottom: 540 + i * 300 },
                children: [],
              });
            }
          }
        }

        const rootChildren: UiNode[] = [
          {
            id: 'chat_view',
            className: 'android.view.View',
            resourceId: 'hatch-chat-view',
            clickable: false,
            editable: false,
            scrollable: true,
            bounds: { left: 0, top: 100, right: 1080, bottom: 2050 },
            children: chatChildren,
          },
          {
            id: 'composer',
            className: 'android.widget.EditText',
            resourceId: 'hatch-message-input',
            clickable: true,
            editable: true,
            scrollable: false,
            bounds: { left: 40, top: 2100, right: 900, bottom: 2260 },
            children: [],
          },
          isGenerating
            ? {
                id: 'stop_btn',
                className: 'android.widget.Button',
                resourceId: 'hatch-stop-button',
                contentDesc: 'Stop generating',
                clickable: true,
                editable: false,
                scrollable: false,
                bounds: { left: 920, top: 2100, right: 1040, bottom: 2260 },
                children: [],
              }
            : {
                id: 'send_btn',
                className: 'android.widget.Button',
                resourceId: 'hatch-send-button',
                contentDesc: 'Send message',
                clickable: true,
                editable: false,
                scrollable: false,
                bounds: { left: 920, top: 2100, right: 1040, bottom: 2260 },
                children: [],
              },
        ];

        return {
          id: 'root',
          className: 'android.widget.FrameLayout',
          clickable: false,
          editable: false,
          scrollable: false,
          bounds: { left: 0, top: 0, right: 1080, bottom: 2400 },
          children: rootChildren,
        };
      },
      async findNode(chain) {
        return findNodeByChain(await this.dumpTree(), chain);
      },
      async click(node) {
        if (node.id === 'send_btn') {
          const sent = pastedTexts[pastedTexts.length - 1] ?? '';
          currentUserPrompts.push(sent);
          if (currentUserPrompts.length === 1) {
            isGenerating = true;
            setTimeout(() => {
              currentBubbles = ['READY_OK'];
              clipboardText = 'READY_OK';
              isGenerating = false;
            }, 25);
          } else {
            isGenerating = true;
            // Stage 1: New empty assistant bubble created alongside READY_OK (must NOT fall back to hatch-chat-view).
            currentBubbles = ['READY_OK', ''];
            noisyDeltaListener?.('READY_OK');
            setTimeout(() => {
              currentBubbles = ['READY_OK', 'Turn 2 answer'];
              noisyDeltaListener?.('Voice input');
            }, 20);
            setTimeout(() => {
              // Stage 2: UI briefly scrolls up to only show Turn 1's user+assistant bubbles or shrinks mid-layout.
              currentUserPrompts = ['[T3:s_hatch] Say READY_OK'];
              currentBubbles = ['READY_OK'];
            }, 45);
            setTimeout(() => {
              currentUserPrompts = ['[T3:s_hatch] Say READY_OK', 'Second turn prompt'];
              currentBubbles = ['READY_OK', 'Turn 2'];
            }, 65);
            setTimeout(() => {
              // Stage 3: Full reply settles; simulate stale clipboard still holding Turn 1's READY_OK when copy button fails to update.
              currentUserPrompts = ['[T3:s_hatch] Say READY_OK', 'Second turn prompt'];
              currentBubbles = ['READY_OK', 'Turn 2 answer complete'];
              clipboardText = 'READY_OK';
              isGenerating = false;
            }, 90);
          }
        } else if (node.id.startsWith('copy_')) {
          copyClicks++;
        }
      },
      async setTextOrPaste(_node, text) {
        pastedTexts.push(text);
        clipboardText = text;
      },
      async readClipboard() {
        return clipboardText;
      },
      async watchTextDeltas(_chain, onSnapshot, signal) {
        noisyDeltaListener = onSnapshot;
        await new Promise<void>((resolve) => {
          if (signal.aborted) {
            resolve();
            return;
          }
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
        noisyDeltaListener = null;
      },
      async pushAttachment(_localPath, remoteFilename) {
        return `/sdcard/Download/muse_bridge/${remoteFilename}`;
      },
      async pullFile() {},
      async screenshot() {
        return Buffer.alloc(0);
      },
    };

    const engine = new ShimEngine({
      driver: hatchDriver,
      selectorRegistry: loadSelectorRegistry(),
      stabilizeMs: 60,
      pollIntervalMs: 15,
      submitTimeoutMs: 500,
      humanPollIntervalMs: 25,
      copySettleMs: 10,
      launchScrcpyFn: (serial) => {
        scrcpyCalls.push(serial);
        return { launched: true, pid: 1 };
      },
    });

    await engine.createSession({ sessionId: 's_hatch' });

    const t1Events: TurnStreamEvent[] = [];
    await engine.submitTurn('s_hatch', { text: 'Say READY_OK' }, (e) =>
      t1Events.push(e),
    );
    const t1Done = t1Events.find((e) => e.type === 'turn.done');
    assert.ok(t1Done && t1Done.type === 'turn.done');
    assert.equal(t1Done.fullMarkdown, 'READY_OK');

    const t2Events: TurnStreamEvent[] = [];
    await engine.submitTurn('s_hatch', { text: 'Second turn prompt' }, (e) =>
      t2Events.push(e),
    );
    const t2Deltas = t2Events
      .filter((e): e is Extract<TurnStreamEvent, { type: 'turn.delta' }> => e.type === 'turn.delta')
      .map((e) => e.textDelta)
      .join('');
    const t2Done = t2Events.find((e) => e.type === 'turn.done');

    assert.ok(copyClicks >= 1);
    assert.equal(t2Deltas, 'Turn 2 answer complete');
    assert.equal(t2Deltas.includes('READY_OK'), false);
    assert.ok(t2Done && t2Done.type === 'turn.done');
    assert.equal(t2Done.fullMarkdown, 'Turn 2 answer complete');
    assert.equal(t2Done.fullMarkdown.includes('READY_OK'), false);
  });

  it('handles hatch-message-assistant-latest -> hatch-message-assistant demotion across 3 turns without leaking prior replies', async () => {
    const pastedTexts: string[] = [];
    let messages: Array<{ role: 'user' | 'assistant' | 'assistant-latest'; text: string }> = [
      { role: 'user', text: 'Old prompt 1' },
      { role: 'assistant', text: 'PREEXISTING_STALE_REPLY' },
      { role: 'user', text: 'Old prompt 2' },
      { role: 'assistant-latest', text: 'PREEXISTING_LATEST' },
    ];
    let isGenerating = false;

    const makeBubbleNode = (id: string, resourceId: string, text: string, top: number): UiNode => ({
      id,
      className: 'android.view.View',
      resourceId,
      clickable: false,
      editable: false,
      scrollable: false,
      bounds: { left: 40, top, right: 1000, bottom: top + 100 },
      children: text
        ? [
            {
              id: `${id}_tv`,
              className: 'android.widget.TextView',
              text,
              clickable: false,
              editable: false,
              scrollable: false,
              bounds: { left: 40, top, right: 1000, bottom: top + 100 },
              children: [],
            },
          ]
        : [],
    });

    const driver: EmulatorDriver = {
      mode: 'a11y-bridge',
      async connect() {},
      async disconnect() {},
      async getForegroundApp() {
        return {
          packageName: 'com.facebook.aura',
          activity: 'com.facebook.aura.MainActivity',
          versionCode: 1062601612,
        };
      },
      async detectScreenState() {
        return 'READY';
      },
      async dumpTree(): Promise<UiNode> {
        const chatChildren = messages.map((m, i) =>
          makeBubbleNode(
            `msg_${i}`,
            m.role === 'user'
              ? 'hatch-message-user'
              : m.role === 'assistant-latest'
                ? 'hatch-message-assistant-latest'
                : 'hatch-message-assistant',
            m.text,
            200 + i * 120,
          ),
        );

        return {
          id: 'root',
          className: 'android.widget.FrameLayout',
          clickable: false,
          editable: false,
          scrollable: false,
          bounds: { left: 0, top: 0, right: 1080, bottom: 2400 },
          children: [
            {
              id: 'chat_view',
              className: 'android.view.View',
              resourceId: 'hatch-chat-view',
              clickable: false,
              editable: false,
              scrollable: true,
              bounds: { left: 0, top: 100, right: 1080, bottom: 2050 },
              children: chatChildren,
            },
            {
              id: 'composer',
              className: 'android.widget.EditText',
              resourceId: 'hatch-message-input',
              clickable: true,
              editable: true,
              scrollable: false,
              bounds: { left: 40, top: 2100, right: 900, bottom: 2260 },
              children: [],
            },
            isGenerating
              ? {
                  id: 'stop_btn',
                  className: 'android.widget.Button',
                  resourceId: 'hatch-stop-button',
                  contentDesc: 'Stop generating',
                  clickable: true,
                  editable: false,
                  scrollable: false,
                  bounds: { left: 920, top: 2100, right: 1040, bottom: 2260 },
                  children: [],
                }
              : {
                  id: 'send_btn',
                  className: 'android.widget.Button',
                  resourceId: 'hatch-send-button',
                  contentDesc: 'Send message',
                  clickable: true,
                  editable: false,
                  scrollable: false,
                  bounds: { left: 920, top: 2100, right: 1040, bottom: 2260 },
                  children: [],
                },
          ],
        };
      },
      async findNode(chain) {
        return findNodeByChain(await this.dumpTree(), chain);
      },
      async click(node) {
        if (node.id !== 'send_btn') return;
        const prompt = pastedTexts[pastedTexts.length - 1] ?? '';
        isGenerating = true;

        // Demote previous assistant-latest into assistant (just like live aura-21-hatch),
        // briefly leaving no assistant-latest before the new reply streams in.
        messages = messages.map((m) =>
          m.role === 'assistant-latest' ? { ...m, role: 'assistant' } : m,
        );
        messages.push({ role: 'user', text: prompt });

        const reply = prompt.includes('ALPHA_1')
          ? 'ALPHA_1'
          : prompt.includes('BETA_2')
            ? 'BETA_2'
            : 'GAMMA_3';

        setTimeout(() => {
          messages.push({ role: 'assistant-latest', text: '' });
        }, 15);
        setTimeout(() => {
          messages[messages.length - 1] = { role: 'assistant-latest', text: reply };
          isGenerating = false;
        }, 40);
      },
      async setTextOrPaste(_node, text) {
        pastedTexts.push(text);
      },
      async readClipboard() {
        return '';
      },
      async watchTextDeltas(_chain, _onSnapshot, signal) {
        await new Promise<void>((resolve) => {
          if (signal.aborted) {
            resolve();
            return;
          }
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
      },
      async pushAttachment(_localPath, remoteFilename) {
        return `/sdcard/Download/muse_bridge/${remoteFilename}`;
      },
      async pullFile() {},
      async screenshot() {
        return Buffer.alloc(0);
      },
    };

    const engine = new ShimEngine({
      driver,
      selectorRegistry: loadSelectorRegistry(),
      stabilizeMs: 50,
      pollIntervalMs: 12,
      submitTimeoutMs: 500,
      humanPollIntervalMs: 25,
      copySettleMs: 10,
    });

    await engine.createSession({ sessionId: 's_demote' });

    for (const expected of ['ALPHA_1', 'BETA_2', 'GAMMA_3']) {
      const events: TurnStreamEvent[] = [];
      await engine.submitTurn('s_demote', { text: `Reply ${expected}` }, (e) =>
        events.push(e),
      );
      const deltas = events
        .filter((e): e is Extract<TurnStreamEvent, { type: 'turn.delta' }> => e.type === 'turn.delta')
        .map((e) => e.textDelta)
        .join('');
      const done = events.find((e) => e.type === 'turn.done');
      assert.equal(deltas, expected);
      assert.ok(done && done.type === 'turn.done');
      assert.equal(done.fullMarkdown, expected);
    }
  });

  it('captures a repeated reply ("BETA_2") on Turn 3 when a large prompt scrolls Turn 1 offscreen', async () => {
    const pastedTexts: string[] = [];
    let visibleMessages: Array<{ role: 'user' | 'assistant' | 'assistant-latest'; text: string }> = [];
    let isGenerating = false;

    const makeNode = (id: string, resourceId: string, text: string, top: number): UiNode => ({
      id,
      className: 'android.view.View',
      resourceId,
      clickable: false,
      editable: false,
      scrollable: false,
      bounds: { left: 40, top, right: 1000, bottom: top + 100 },
      children: text
        ? [
            {
              id: `${id}_tv`,
              className: 'android.widget.TextView',
              text,
              clickable: false,
              editable: false,
              scrollable: false,
              bounds: { left: 40, top, right: 1000, bottom: top + 100 },
              children: [],
            },
          ]
        : [],
    });

    const driver: EmulatorDriver = {
      mode: 'a11y-bridge',
      async connect() {},
      async disconnect() {},
      async getForegroundApp() {
        return {
          packageName: 'com.facebook.aura',
          activity: 'com.facebook.aura.MainActivity',
          versionCode: 1062601612,
        };
      },
      async detectScreenState() {
        return 'READY';
      },
      async dumpTree(): Promise<UiNode> {
        const chatChildren = visibleMessages.map((m, idx) =>
          makeNode(
            `m_${idx}`,
            m.role === 'user'
              ? 'hatch-message-user'
              : m.role === 'assistant-latest'
                ? 'hatch-message-assistant-latest'
                : 'hatch-message-assistant',
            m.text,
            200 + idx * 120,
          ),
        );

        return {
          id: 'root',
          className: 'android.widget.FrameLayout',
          clickable: false,
          editable: false,
          scrollable: false,
          bounds: { left: 0, top: 0, right: 1080, bottom: 2400 },
          children: [
            {
              id: 'chat_view',
              className: 'android.view.View',
              resourceId: 'hatch-chat-view',
              clickable: false,
              editable: false,
              scrollable: true,
              bounds: { left: 0, top: 100, right: 1080, bottom: 2050 },
              children: chatChildren,
            },
            {
              id: 'composer',
              className: 'android.widget.EditText',
              resourceId: 'hatch-message-input',
              clickable: true,
              editable: true,
              scrollable: false,
              bounds: { left: 40, top: 2100, right: 900, bottom: 2260 },
              children: [],
            },
            isGenerating
              ? {
                  id: 'stop_btn',
                  className: 'android.widget.Button',
                  resourceId: 'hatch-stop-button',
                  contentDesc: 'Stop generating',
                  clickable: true,
                  editable: false,
                  scrollable: false,
                  bounds: { left: 920, top: 2100, right: 1040, bottom: 2260 },
                  children: [],
                }
              : {
                  id: 'send_btn',
                  className: 'android.widget.Button',
                  resourceId: 'hatch-send-button',
                  contentDesc: 'Send message',
                  clickable: true,
                  editable: false,
                  scrollable: false,
                  bounds: { left: 920, top: 2100, right: 1040, bottom: 2260 },
                  children: [],
                },
          ],
        };
      },
      async findNode(chain) {
        return findNodeByChain(await this.dumpTree(), chain);
      },
      async click(node) {
        if (node.id !== 'send_btn') return;
        const prompt = pastedTexts[pastedTexts.length - 1] ?? '';
        isGenerating = true;

        // Demote any previous assistant-latest to assistant.
        visibleMessages = visibleMessages.map((m) =>
          m.role === 'assistant-latest' ? { ...m, role: 'assistant' } : m,
        );
        visibleMessages.push({ role: 'user', text: prompt });

        if (prompt.length > 10_000) {
          // Large Turn 3 prompt scrolls Turn 1 & Turn 2 offscreen, leaving only the new user prompt
          // rendered with Markdown heading markers (`# `) stripped by Muse!
          const renderedPrompt = prompt.replace(/^#\s+/gm, '').slice(0, 4096);
          visibleMessages = [{ role: 'user', text: renderedPrompt }];
          setTimeout(() => {
            visibleMessages.push({ role: 'assistant-latest', text: 'BETA_2' });
            isGenerating = false;
          }, 30);
        } else if (prompt.includes('ALPHA_1')) {
          setTimeout(() => {
            visibleMessages.push({ role: 'assistant-latest', text: 'ALPHA_1' });
            isGenerating = false;
          }, 25);
        } else {
          setTimeout(() => {
            visibleMessages.push({ role: 'assistant-latest', text: 'BETA_2' });
            isGenerating = false;
          }, 25);
        }
      },
      async setTextOrPaste(_node, text) {
        pastedTexts.push(text);
      },
      async readClipboard() {
        return '';
      },
      async watchTextDeltas(_chain, _onSnapshot, signal) {
        await new Promise<void>((resolve) => {
          if (signal.aborted) {
            resolve();
            return;
          }
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
      },
      async pushAttachment(_localPath, remoteFilename) {
        return `/sdcard/Download/muse_bridge/${remoteFilename}`;
      },
      async pullFile() {},
      async screenshot() {
        return Buffer.alloc(0);
      },
    };

    const engine = new ShimEngine({
      driver,
      selectorRegistry: loadSelectorRegistry(),
      stabilizeMs: 50,
      pollIntervalMs: 12,
      submitTimeoutMs: 500,
      humanPollIntervalMs: 25,
      copySettleMs: 10,
    });

    await engine.createSession({ sessionId: 's_repeat_scroll' });

    const run = async (text: string) => {
      const events: TurnStreamEvent[] = [];
      await engine.submitTurn('s_repeat_scroll', { text }, (e) => events.push(e));
      return events;
    };

    // Turn 1: BETA_2
    const t1 = await run('Reply BETA_2');
    const t1Done = t1.find((e) => e.type === 'turn.done');
    assert.ok(t1Done && t1Done.type === 'turn.done');
    assert.equal(t1Done.fullMarkdown, 'BETA_2');

    // Turn 2: ALPHA_1
    const t2 = await run('Reply ALPHA_1');
    const t2Done = t2.find((e) => e.type === 'turn.done');
    assert.ok(t2Done && t2Done.type === 'turn.done');
    assert.equal(t2Done.fullMarkdown, 'ALPHA_1');

    // Turn 3: 17 KB Markdown prompt (# Heading) scrolling Turn 1 & Turn 2 offscreen, repeating BETA_2
    const bigPrompt = `# T3 Code Context Handoff\n${'Context handoff line\n'.repeat(850)}Reply with BETA_2.`;
    const t3 = await run(bigPrompt);
    const t3Done = t3.find((e) => e.type === 'turn.done');
    const t3Deltas = t3
      .filter((e): e is Extract<TurnStreamEvent, { type: 'turn.delta' }> => e.type === 'turn.delta')
      .map((e) => e.textDelta)
      .join('');
    assert.equal(t3Deltas, 'BETA_2');
    assert.ok(t3Done && t3Done.type === 'turn.done');
    assert.equal(t3Done.fullMarkdown, 'BETA_2');
  });

  it('computeDelta and truncatePayloadToByteBudget handle shrinking/resetting snapshots and UTF-8 limits safely', () => {
    assert.equal(computeDelta('', 'Hello'), 'Hello');
    assert.equal(computeDelta('Hello', 'Hello world'), ' world');
    assert.equal(computeDelta('Hello world', 'Hello'), '');
    assert.equal(computeDelta('Turn 2 answer', 'READY_OK'), '');
    assert.equal(computeDelta('READY_OK', 'Turn 2 answer'), '');
    assert.equal(computeDelta('Hello *wo', 'Hello **world**'), '*world**');
    assert.equal(computeDelta('Hello world', 'Hello, world!'), ', world!');

    const emojiText = '😀'.repeat(100);
    const budgeted = truncatePayloadToByteBudget(emojiText, 120);
    assert.ok(Buffer.byteLength(budgeted, 'utf8') <= 120);
    assert.match(budgeted, /\[TRUNCATED: \d+ chars omitted\]/);
  });

  it('serializes concurrent turns behind the single-flight screen mutex', async () => {
    const driver = new MockEmulatorDriver();
    const engine = createFastEngine(driver, []);
    const order: string[] = [];

    driver.onSend = (txt) => {
      const label = txt.includes('first') ? 'first' : 'second';
      order.push(`start:${label}`);
      driver.isGenerating = true;
      setTimeout(() => {
        driver.assistantText = `reply:${label}`;
        driver.clipboardText = `reply:${label}`;
        driver.isGenerating = false;
        order.push(`end:${label}`);
      }, 70);
    };

    await engine.createSession({ sessionId: 's1' });
    await engine.createSession({ sessionId: 's2' });

    const events1: TurnStreamEvent[] = [];
    const events2: TurnStreamEvent[] = [];

    await Promise.all([
      engine.submitTurn('s1', { text: 'first prompt' }, (e) => events1.push(e)),
      engine.submitTurn('s2', { text: 'second prompt' }, (e) => events2.push(e)),
    ]);

    assert.ok(events2.some((e) => e.type === 'turn.queued' && e.position === 1));
    assert.deepEqual(order, [
      'start:first',
      'end:first',
      'start:second',
      'end:second',
    ]);
  });

  it('pauses on LOGIN_REQUIRED, launches scrcpy, and resumes when READY', async () => {
    const driver = new MockEmulatorDriver();
    driver.screenState = 'LOGIN_REQUIRED';
    const scrcpyCalls: string[] = [];
    const engine = createFastEngine(driver, scrcpyCalls);

    driver.onSend = () => {
      driver.isGenerating = true;
      setTimeout(() => {
        driver.assistantText = 'Welcome back';
        driver.clipboardText = 'Welcome back';
        driver.isGenerating = false;
      }, 25);
    };

    setTimeout(() => {
      driver.screenState = 'READY';
    }, 60);

    await engine.createSession({ sessionId: 's_human' });
    const events: TurnStreamEvent[] = [];
    await engine.submitTurn('s_human', { text: 'Resume me' }, (e) =>
      events.push(e),
    );

    const humanEvt = events.find((e) => e.type === 'turn.human_required');
    assert.ok(humanEvt && humanEvt.type === 'turn.human_required');
    assert.equal(humanEvt.reason, 'LOGIN_REQUIRED');
    assert.equal(humanEvt.scrcpyLaunched, true);
    assert.equal(scrcpyCalls.length, 1);
    assert.ok(events.some((e) => e.type === 'turn.done'));
  });

  it('cancels an active turn and taps stop_button', async () => {
    const driver = new MockEmulatorDriver();
    const engine = createFastEngine(driver, []);
    let stopped = false;
    driver.onStop = () => {
      stopped = true;
    };
    driver.onSend = () => {
      driver.isGenerating = true;
      driver.assistantText = 'Long streaming output...';
    };

    await engine.createSession({ sessionId: 's_cancel' });
    const events: TurnStreamEvent[] = [];
    const turnPromise = engine.submitTurn('s_cancel', { text: 'Go' }, (e) =>
      events.push(e),
    );

    setTimeout(() => {
      void engine.cancelTurn('s_cancel');
    }, 50);

    await turnPromise;
    assert.equal(stopped, true);
    const errEvt = events.find((e) => e.type === 'turn.error');
    assert.ok(errEvt && errEvt.type === 'turn.error');
    assert.equal(errEvt.code, 'CANCELLED');
  });
});

describe('HTTP + SSE daemon', () => {
  it('enforces auth and serves health, sessions, SSE turns, cancel, inspect, and human/view', async () => {
    const driver = new MockEmulatorDriver();
    const scrcpyCalls: string[] = [];
    const engine = createFastEngine(driver, scrcpyCalls);

    driver.onSend = () => {
      driver.isGenerating = true;
      setTimeout(() => {
        driver.assistantText = 'SSE streamed reply';
        driver.clipboardText = 'SSE **lossless** reply';
        driver.isGenerating = false;
      }, 30);
    };

    const handle = createShimServer({
      engine,
      host: '127.0.0.1',
      port: 0,
      authToken: 'secret-token',
    });
    const url = await handle.start();

    try {
      // Unauthenticated -> 401
      const unauth = await fetch(`${url}/health`);
      assert.equal(unauth.status, 401);

      const authHeaders = {
        Authorization: 'Bearer secret-token',
        'Content-Type': 'application/json',
      };

      // GET /health
      const healthRes = await fetch(`${url}/health`, { headers: authHeaders });
      assert.equal(healthRes.status, 200);
      const health = (await healthRes.json()) as Record<string, unknown>;
      assert.equal(health.ok, true);
      assert.equal(health.screenState, 'READY');
      assert.equal(health.driverMode, 'a11y-bridge');

      // Unknown session -> 404
      const missingRes = await fetch(`${url}/sessions/nope/turn`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ text: 'hi' }),
      });
      assert.equal(missingRes.status, 404);

      // POST /sessions
      const sessRes = await fetch(`${url}/sessions`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ sessionId: 'http_1', title: 'Test' }),
      });
      assert.equal(sessRes.status, 201);
      const sess = (await sessRes.json()) as { museAnchorTag: string };
      assert.equal(sess.museAnchorTag, '[T3:http_1]');

      // POST /sessions/:id/turn (SSE)
      const turnRes = await fetch(`${url}/sessions/http_1/turn`, {
        method: 'POST',
        headers: { ...authHeaders, Accept: 'text/event-stream' },
        body: JSON.stringify({ text: 'Ping' }),
      });
      assert.equal(turnRes.status, 200);
      assert.match(turnRes.headers.get('content-type') ?? '', /text\/event-stream/);
      const sseText = await turnRes.text();
      const events = sseText
        .split('\n\n')
        .filter((f) => f.includes('data:'))
        .map((f) => {
          const line = f.split('\n').find((l) => l.startsWith('data:'))!;
          return JSON.parse(line.slice(5).trim()) as TurnStreamEvent;
        });

      assert.ok(events.some((e) => e.type === 'turn.started'));
      const done = events.find((e) => e.type === 'turn.done');
      assert.ok(done && done.type === 'turn.done');
      assert.equal(done.fullMarkdown, 'SSE **lossless** reply');

      // POST /sessions/:id/cancel
      const cancelRes = await fetch(`${url}/sessions/http_1/cancel`, {
        method: 'POST',
        headers: authHeaders,
      });
      assert.equal(cancelRes.status, 200);

      // POST /ui/inspect
      const inspectRes = await fetch(`${url}/ui/inspect`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ screenshot: true }),
      });
      assert.equal(inspectRes.status, 200);
      const inspectBody = (await inspectRes.json()) as {
        screenshotBase64?: string;
        selectorChecks: Array<{ selector: string; matched: boolean }>;
      };
      assert.ok(inspectBody.screenshotBase64);
      assert.ok(
        inspectBody.selectorChecks.some(
          (c) => c.selector === 'composer_input' && c.matched,
        ),
      );

      // POST /human/view
      const humanRes = await fetch(`${url}/human/view`, {
        method: 'POST',
        headers: authHeaders,
      });
      assert.equal(humanRes.status, 200);
      assert.equal(scrcpyCalls.length, 1);
    } finally {
      await handle.stop();
    }
  });

  it('extends stabilization window for incomplete mid-sentence, code-fence, or <hands_call> snapshots', () => {
    assert.equal(isLikelyIncompleteStreamSnapshot('This sentence paused mid'), true);
    assert.equal(
      isLikelyIncompleteStreamSnapshot('<hands_call id="c1">{"tool":"fs_read"'),
      true,
    );
    assert.equal(isLikelyIncompleteStreamSnapshot('```ts\nconst x = 1;'), true);
    assert.equal(isLikelyIncompleteStreamSnapshot('All done!'), false);
    assert.equal(isLikelyIncompleteStreamSnapshot('READY_OK'), false);
    assert.equal(
      isLikelyIncompleteStreamSnapshot('<hands_call id="c1">{"tool":"fs_list","args":{}}</hands_call>'),
      false,
    );

    // Live stabilization window (2500ms) extends to >=5000ms when mid-sentence,
    // while fast unit-test windows (<500ms) stay untouched.
    assert.equal(effectiveStabilizeWindowMs('This sentence paused mid', 2500), 5000);
    assert.equal(effectiveStabilizeWindowMs('Complete sentence.', 2500), 2500);
    assert.equal(effectiveStabilizeWindowMs('This sentence paused mid', 50), 50);
  });

  it('computeDelta continues streaming cleanly when Muse strips leading Markdown markers mid-reply', () => {
    const beforeItalicClose =
      '*First sentence in italics while streaming more words here';
    const afterItalicClose =
      'First sentence in italics while streaming more words here and then a tool call.\n<hands_call id="c4">{"tool": "mcp__t3-code__orchestrator_capabilities", "args": {}}</hands_call>';

    assert.equal(
      computeDelta(beforeItalicClose, afterItalicClose),
      ' and then a tool call.\n<hands_call id="c4">{"tool": "mcp__t3-code__orchestrator_capabilities", "args": {}}</hands_call>',
    );

    // Stripping markers with no newly appended characters emits empty delta (no duplication).
    assert.equal(computeDelta('*Hello world*', 'Hello world'), '');

    // Short leading-marker re-render with appended tokens still emits only the new tail.
    assert.equal(computeDelta('*Hi', 'Hi there!'), ' there!');

    // Completely unrelated strings still return empty delta.
    assert.equal(
      computeDelta('First completely unrelated message', 'Second totally different reply'),
      '',
    );
  });

  it('emits retryable EMPTY_RESPONSE quickly when Muse returns to idle with no assistant text', async () => {
    const driver = new MockEmulatorDriver();
    const engine = new ShimEngine({
      driver,
      selectorRegistry: loadSelectorRegistry(),
      stabilizeMs: 60,
      pollIntervalMs: 15,
      submitTimeoutMs: 500,
      emptyResponseTimeoutMs: 90,
      turnTimeoutMs: 5_000,
      humanPollIntervalMs: 25,
      copySettleMs: 10,
    });

    driver.onSend = () => {
      driver.isGenerating = true;
      setTimeout(() => {
        // Muse drops back to idle without producing any assistant bubble text.
        driver.isGenerating = false;
      }, 25);
    };

    await engine.createSession({ sessionId: 's_empty' });
    const startedAt = Date.now();
    const events: TurnStreamEvent[] = [];
    await engine.submitTurn('s_empty', { text: 'Huge resumed prompt' }, (e) =>
      events.push(e),
    );
    const elapsedMs = Date.now() - startedAt;

    const err = events.find((e) => e.type === 'turn.error');
    assert.ok(err && err.type === 'turn.error');
    assert.equal(err.code, 'EMPTY_RESPONSE');
    assert.equal(err.retryable, true);
    assert.ok(
      elapsedMs < 1_500,
      `Expected fast EMPTY_RESPONSE (<1500ms), got ${elapsedMs}ms`,
    );
  });

  it('ignores voice-note audio players and RadioButton quick-reply cards appended beneath a streaming prose bubble', async () => {
    const proseBubble: UiNode = {
      id: 'n79',
      className: 'android.view.View',
      resourceId: 'hatch-message-assistant',
      clickable: false,
      editable: false,
      scrollable: false,
      bounds: { left: 0, top: 927, right: 1080, bottom: 1471 },
      children: [
        {
          id: 'n85',
          className: 'android.widget.TextView',
          text: 'Hello there.',
          clickable: false,
          editable: false,
          scrollable: false,
          bounds: { left: 84, top: 1001, right: 917, bottom: 1112 },
          children: [],
        },
      ],
    };
    const audioWidget: UiNode = {
      id: 'n87',
      className: 'android.view.View',
      resourceId: 'hatch-message-assistant',
      clickable: false,
      editable: false,
      scrollable: false,
      bounds: { left: 0, top: 1471, right: 1080, bottom: 1609 },
      children: [
        {
          id: 'n91',
          className: 'android.widget.Button',
          contentDesc: 'Play',
          clickable: true,
          editable: false,
          scrollable: false,
          bounds: { left: 39, top: 1483, right: 165, bottom: 1609 },
          children: [],
        },
        {
          id: 'n92',
          className: 'android.widget.ProgressBar',
          contentDesc: 'Audio progress',
          clickable: false,
          editable: false,
          scrollable: false,
          bounds: { left: 163, top: 1514, right: 809, bottom: 1577 },
          children: [],
        },
        {
          id: 'n93',
          className: 'android.widget.TextView',
          text: '0:30',
          clickable: false,
          editable: false,
          scrollable: false,
          bounds: { left: 841, top: 1522, right: 917, bottom: 1570 },
          children: [],
        },
      ],
    };
    const radioWidget: UiNode = {
      id: 'n94',
      className: 'android.view.View',
      resourceId: 'hatch-message-assistant-latest',
      clickable: false,
      editable: false,
      scrollable: false,
      bounds: { left: 0, top: 1609, right: 1080, bottom: 1959 },
      children: [
        {
          id: 'n97',
          className: 'android.view.View',
          clickable: true,
          editable: false,
          scrollable: false,
          bounds: { left: 84, top: 1658, right: 917, bottom: 1784 },
          children: [
            {
              id: 'n98',
              className: 'android.widget.TextView',
              text: 'Option A',
              clickable: false,
              editable: false,
              scrollable: false,
              bounds: { left: 116, top: 1695, right: 885, bottom: 1748 },
              children: [],
            },
            {
              id: 'n99',
              className: 'android.widget.RadioButton',
              clickable: false,
              editable: false,
              scrollable: false,
              bounds: { left: 84, top: 1663, right: 917, bottom: 1779 },
              children: [],
            },
          ],
        },
      ],
    };

    assert.equal(isNonProseAssistantWidget(proseBubble), false);
    assert.equal(isNonProseAssistantWidget(audioWidget), true);
    assert.equal(isNonProseAssistantWidget(radioWidget), true);

    const pastedTexts: string[] = [];
    let isGenerating = false;
    let stage = 0;

    const driver: EmulatorDriver = {
      mode: 'a11y-bridge',
      async connect() {},
      async disconnect() {},
      async getForegroundApp() {
        return {
          packageName: 'com.facebook.aura',
          activity: 'com.facebook.aura.MainActivity',
          versionCode: 1062601612,
        };
      },
      async detectScreenState() {
        return 'READY';
      },
      async dumpTree(): Promise<UiNode> {
        const chatChildren: UiNode[] = [];
        if (stage >= 1) {
          chatChildren.push({
            id: 'u1',
            className: 'android.view.View',
            resourceId: 'hatch-message-user',
            text: pastedTexts[pastedTexts.length - 1] ?? 'hi?',
            clickable: false,
            editable: false,
            scrollable: false,
            bounds: { left: 0, top: 72, right: 1080, bottom: 300 },
            children: [],
          });
        }
        if (stage === 1) {
          chatChildren.push({
            ...proseBubble,
            resourceId: 'hatch-message-assistant-latest',
            children: [
              {
                ...proseBubble.children[0]!,
                text: 'First half — shall I send my',
              },
            ],
          });
        } else if (stage >= 2) {
          chatChildren.push({
            ...proseBubble,
            resourceId: 'hatch-message-assistant',
            children: [
              {
                ...proseBubble.children[0]!,
                text:
                  stage === 2
                    ? 'First half — shall I send my'
                    : 'First half — shall I send my agent back in to finish the job?',
              },
            ],
          });
          chatChildren.push(audioWidget);
          chatChildren.push(radioWidget);
        }

        return {
          id: 'root',
          className: 'android.widget.FrameLayout',
          clickable: false,
          editable: false,
          scrollable: false,
          bounds: { left: 0, top: 0, right: 1080, bottom: 2400 },
          children: [
            {
              id: 'chat_view',
              className: 'android.view.View',
              resourceId: 'hatch-chat-view',
              clickable: false,
              editable: false,
              scrollable: true,
              bounds: { left: 0, top: 0, right: 1080, bottom: 2000 },
              children: chatChildren,
            },
            {
              id: 'composer',
              className: 'android.widget.EditText',
              resourceId: 'hatch-message-input',
              clickable: true,
              editable: true,
              scrollable: false,
              bounds: { left: 158, top: 2027, right: 906, bottom: 2153 },
              children: [],
            },
            isGenerating
              ? {
                  id: 'stop_btn',
                  className: 'android.widget.Button',
                  resourceId: 'hatch-stop-button',
                  contentDesc: 'Stop generating',
                  clickable: true,
                  editable: false,
                  scrollable: false,
                  bounds: { left: 920, top: 2027, right: 1040, bottom: 2153 },
                  children: [],
                }
              : {
                  id: 'send_btn',
                  className: 'android.widget.Button',
                  resourceId: 'hatch-send-button',
                  contentDesc: 'Send message',
                  clickable: true,
                  editable: false,
                  scrollable: false,
                  bounds: { left: 920, top: 2027, right: 1040, bottom: 2153 },
                  children: [],
                },
          ],
        };
      },
      async findNode(chain) {
        return findNodeByChain(await this.dumpTree(), chain);
      },
      async click(node) {
        if (node.id !== 'send_btn') return;
        isGenerating = true;
        stage = 1;
        setTimeout(() => {
          // Audio widget + RadioButton quick replies appear while prose is still streaming.
          stage = 2;
        }, 20);
        setTimeout(() => {
          // Prose finishes streaming while audio + radio widgets stay below it.
          stage = 3;
          isGenerating = false;
        }, 45);
      },
      async setTextOrPaste(_node, text) {
        pastedTexts.push(text);
      },
      async readClipboard() {
        return '';
      },
      async watchTextDeltas(_chain, _onSnapshot, signal) {
        await new Promise<void>((resolve) => {
          if (signal.aborted) {
            resolve();
            return;
          }
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
      },
      async pushAttachment(_localPath, remoteFilename) {
        return `/sdcard/Download/muse_bridge/${remoteFilename}`;
      },
      async pullFile() {},
      async screenshot() {
        return Buffer.alloc(0);
      },
    };

    const clickedNodes: string[] = [];
    const capturedCalls: Array<{ durationLabel?: string; durationSec?: number }> = [];

    const engine = new ShimEngine({
      driver: {
        ...driver,
        async click(node) {
          clickedNodes.push(node.id);
          await driver.click(node);
        },
      },
      selectorRegistry: loadSelectorRegistry(),
      stabilizeMs: 50,
      pollIntervalMs: 12,
      submitTimeoutMs: 500,
      humanPollIntervalMs: 25,
      copySettleMs: 10,
      captureVoiceClips: true,
      captureVoiceClipFn: async (params) => {
        capturedCalls.push({
          durationLabel: params.widget.durationLabel,
          durationSec: params.widget.durationSec,
        });
        await params.onStartPlayback();
        return {
          filePath: 'C:/tmp/muse-voices/s_widgets/test_0m30s.m4a',
          mimeType: 'audio/mp4',
          durationLabel: params.widget.durationLabel,
          durationSec: params.widget.durationSec,
        };
      },
    });

    assert.equal(parseDurationSeconds('0:30'), 30);
    assert.equal(parseDurationSeconds('1:05'), 65);
    assert.equal(parseDurationSeconds('1:02:03'), 3723);
    const widgetInfo = extractAudioWidgetInfo(audioWidget);
    assert.ok(widgetInfo);
    assert.equal(widgetInfo.playButton.id, 'n91');
    assert.equal(widgetInfo.durationLabel, '0:30');
    assert.equal(widgetInfo.durationSec, 30);
    assert.equal(extractAudioWidgetInfo(proseBubble), null);
    assert.equal(extractAudioWidgetInfo(radioWidget), null);

    await engine.createSession({ sessionId: 's_widgets' });
    const events: TurnStreamEvent[] = [];
    await engine.submitTurn('s_widgets', { text: 'hi?' }, (e) => events.push(e));

    const deltas = events
      .filter((e): e is Extract<TurnStreamEvent, { type: 'turn.delta' }> => e.type === 'turn.delta')
      .map((e) => e.textDelta)
      .join('');
    const done = events.find((e) => e.type === 'turn.done');

    const expected = 'First half — shall I send my agent back in to finish the job?';
    assert.equal(deltas, expected);
    assert.ok(events.some((e) => e.type === 'turn.status' && e.message.includes('0:30')));
    assert.equal(capturedCalls.length, 1);
    assert.equal(capturedCalls[0]?.durationSec, 30);
    assert.ok(clickedNodes.includes('n91'));
    assert.ok(done && done.type === 'turn.done');
    assert.equal(done.fullMarkdown, expected);
    assert.equal(done.voiceClips?.length, 1);
    assert.equal(
      done.voiceClips?.[0]?.filePath,
      'C:/tmp/muse-voices/s_widgets/test_0m30s.m4a',
    );
  });

  it('recovers lossless Markdown embeds via long-press Copy when copy_button_last is absent', async () => {
    assert.equal(
      isCompatibleCopiedMarkdown(
        '*She smiles.* Watch this:\n\n![Video](C:/out/clip.mp4)\n\nVerified: **4.0s**, [clip.mp4](/C:/out/clip.mp4).',
        'She smiles. Watch this:\nVerified: 4.0s, clip.mp4.',
      ),
      true,
    );
    assert.equal(
      isCompatibleCopiedMarkdown(
        'Completely unrelated clipboard password or URL',
        'She smiles. Watch this:\nVerified: 4.0s, clip.mp4.',
      ),
      false,
    );

    const driver = new MockEmulatorDriver();
    driver.hasCopyButton = false;
    const rawMarkdown =
      'Rendered video ready:\n\n![Clip](C:/out/clip.mp4)\n\n![Sheet](C:/out/contact.png)';
    let longPressCalls = 0;

    const engine = new ShimEngine({
      driver,
      selectorRegistry: loadSelectorRegistry(),
      stabilizeMs: 50,
      pollIntervalMs: 15,
      submitTimeoutMs: 500,
      humanPollIntervalMs: 25,
      copySettleMs: 10,
      captureVoiceClips: false,
      longPressCopyEnabled: true,
      longPressCopyFn: async ({ bubbleNode, renderedSnapshot }) => {
        longPressCalls++;
        const target = findLongPressTarget(bubbleNode);
        assert.ok(target && target.x > 0 && target.y > 0);
        assert.equal(renderedSnapshot, 'Rendered video ready:');
        return rawMarkdown;
      },
    });

    assert.ok(
      findCopyMenuNode({
        id: 'root',
        className: 'android.view.ViewGroup',
        clickable: false,
        editable: false,
        scrollable: false,
        bounds: { left: 0, top: 0, right: 500, bottom: 500 },
        children: [
          {
            id: 'copy_item',
            className: 'android.widget.TextView',
            text: 'Copy',
            clickable: false,
            editable: false,
            scrollable: false,
            bounds: { left: 100, top: 100, right: 200, bottom: 150 },
            children: [],
          },
        ],
      }),
    );

    driver.onSend = () => {
      driver.isGenerating = true;
      setTimeout(() => {
        driver.assistantText = 'Rendered video ready:';
        driver.isGenerating = false;
      }, 25);
    };

    await engine.createSession({ sessionId: 's_lpcopy' });
    const events: TurnStreamEvent[] = [];
    await engine.submitTurn('s_lpcopy', { text: 'Show me' }, (e) => events.push(e));

    assert.equal(longPressCalls, 1);
    const done = events.find((e) => e.type === 'turn.done');
    assert.ok(done && done.type === 'turn.done');
    assert.equal(done.captureMethod, 'clipboard_copy');
    assert.equal(done.fullMarkdown, rawMarkdown);
  });

  it('attaches image attachments via attachMediaFn before submitting prompt text', async () => {
    const pickerTree: UiNode = {
      id: 'root',
      className: 'android.widget.FrameLayout',
      clickable: false,
      editable: false,
      scrollable: false,
      bounds: { left: 0, top: 0, right: 1080, bottom: 2400 },
      children: [
        {
          id: 'tile2',
          className: 'android.view.View',
          contentDesc: 'Photo taken on Jul 17, 2026 6:32 AM',
          clickable: true,
          editable: false,
          scrollable: false,
          bounds: { left: 361, top: 1292, right: 719, bottom: 1650 },
          children: [],
        },
        {
          id: 'tile1',
          className: 'android.view.View',
          contentDesc: 'Photo taken on Dec 21, 2026 6:34 AM',
          clickable: true,
          editable: false,
          scrollable: false,
          bounds: { left: 0, top: 1292, right: 358, bottom: 1650 },
          children: [],
        },
        {
          id: 'done_btn',
          className: 'android.widget.TextView',
          text: 'Done',
          clickable: false,
          editable: false,
          scrollable: false,
          bounds: { left: 866, top: 2175, right: 949, bottom: 2228 },
          children: [],
        },
      ],
    };
    const tiles = findPhotoPickerTiles(pickerTree);
    assert.deepEqual(tiles.map((t) => t.id), ['tile1', 'tile2']);
    assert.equal(findPhotoPickerConfirmNode(pickerTree)?.id, 'done_btn');

    const driver = new MockEmulatorDriver();
    const baseDump = driver.dumpTree.bind(driver);
    driver.dumpTree = async () => {
      const t = await baseDump();
      t.children.push({
        id: 'attach_btn',
        className: 'android.widget.Button',
        contentDesc: 'Add attachment',
        clickable: true,
        editable: false,
        scrollable: false,
        bounds: { left: 48, top: 2028, right: 174, bottom: 2154 },
        children: [],
      });
      return t;
    };

    const attachedNames: string[] = [];
    const engine = new ShimEngine({
      driver,
      selectorRegistry: loadSelectorRegistry(),
      stabilizeMs: 50,
      pollIntervalMs: 15,
      submitTimeoutMs: 500,
      humanPollIntervalMs: 25,
      copySettleMs: 10,
      captureVoiceClips: false,
      attachMediaEnabled: true,
      attachMediaFn: async ({ attachments, attachButton }) => {
        assert.equal(attachButton.id, 'attach_btn');
        for (const a of attachments) attachedNames.push(a.displayName ?? a.localPath);
        return { attachedCount: attachments.length, remotePaths: [] };
      },
    });

    driver.onSend = () => {
      driver.isGenerating = true;
      setTimeout(() => {
        driver.assistantText = 'I can see her now!';
        driver.isGenerating = false;
      }, 25);
    };

    await engine.createSession({ sessionId: 's_img' });
    const events: TurnStreamEvent[] = [];
    await engine.submitTurn(
      's_img',
      {
        text: 'What do you see?',
        attachments: [
          { localPath: 'C:/tmp/sample.jpg', mimeType: 'image/jpeg', displayName: 'sample.jpg' },
        ],
      },
      (e) => events.push(e),
    );

    assert.deepEqual(attachedNames, ['sample.jpg']);
    assert.equal(driver.pushedAttachments.length, 0);
    assert.ok(events.some((e) => e.type === 'turn.status' && e.message.includes('Attaching 1 image')));
    assert.ok(events.some((e) => e.type === 'turn.status' && e.message.includes('Attached 1/1 image')));
    const done = events.find((e) => e.type === 'turn.done');
    assert.ok(done && done.type === 'turn.done');
    assert.equal(done.fullMarkdown, 'I can see her now!');
  });

  it('excludes Photo Picker tiles overlapped by the SelectionBar (Deselect all / Done) and parses selection + preview counts', () => {
    const pickerTree: UiNode = {
      id: 'root',
      className: 'android.widget.FrameLayout',
      clickable: false,
      editable: false,
      scrollable: false,
      bounds: { left: 0, top: 0, right: 1080, bottom: 2400 },
      children: [
        {
          id: 'row0_col0',
          className: 'android.view.View',
          contentDesc: 'Photo taken on Dec 21, 2026 9:40 AM',
          clickable: true,
          editable: false,
          scrollable: false,
          bounds: { left: 0, top: 1292, right: 358, bottom: 1650 },
          children: [
            {
              id: 'sel0',
              className: 'android.view.View',
              contentDesc: 'Selected',
              clickable: false,
              editable: false,
              scrollable: false,
              bounds: { left: 11, top: 1303, right: 74, bottom: 1366 },
              children: [],
            },
          ],
        },
        {
          id: 'row1_col0',
          className: 'android.view.View',
          contentDesc: 'Photo taken on Dec 21, 2026 9:39 AM',
          clickable: true,
          editable: false,
          scrollable: false,
          bounds: { left: 0, top: 1653, right: 358, bottom: 2011 },
          children: [],
        },
        {
          // Tile 6 in half-sheet Photo Picker: center y=2193 overlaps "Deselect all" (y=2170..2233)!
          id: 'row2_col0_occluded',
          className: 'android.view.View',
          contentDesc: 'Photo taken on Dec 21, 2026 9:38 AM',
          clickable: true,
          editable: false,
          scrollable: false,
          bounds: { left: 0, top: 2014, right: 358, bottom: 2372 },
          children: [],
        },
        {
          id: 'deselect_all',
          className: 'android.view.View',
          contentDesc: 'Deselect all',
          clickable: true,
          editable: false,
          scrollable: false,
          bounds: { left: 100, top: 2170, right: 163, bottom: 2233 },
          children: [],
        },
        {
          id: 'selected_counter',
          className: 'android.widget.TextView',
          contentDesc: '6 photos or videos selected',
          text: '6',
          clickable: false,
          editable: false,
          scrollable: false,
          bounds: { left: 205, top: 2165, right: 240, bottom: 2238 },
          children: [],
        },
        {
          id: 'done_btn',
          className: 'android.widget.TextView',
          text: 'Done',
          clickable: true,
          editable: false,
          scrollable: false,
          bounds: { left: 866, top: 2175, right: 949, bottom: 2228 },
          children: [],
        },
      ],
    };

    const allTiles = findPhotoPickerTiles(pickerTree);
    assert.equal(allTiles.length, 3);
    const safeTiles = findSafePhotoPickerTiles(pickerTree);
    assert.deepEqual(
      safeTiles.map((t) => t.id),
      ['row0_col0', 'row1_col0'],
    );
    assert.equal(isPhotoTileSelected(safeTiles[0]!), true);
    assert.equal(isPhotoTileSelected(safeTiles[1]!), false);
    assert.equal(parseSelectedCount(pickerTree), 6);

    const composerWithPreviews: UiNode = {
      id: 'root',
      className: 'android.widget.FrameLayout',
      clickable: false,
      editable: false,
      scrollable: false,
      bounds: { left: 0, top: 0, right: 1080, bottom: 2400 },
      children: [
        {
          id: 'p1',
          className: 'android.view.View',
          contentDesc: 'View image',
          clickable: true,
          editable: false,
          scrollable: false,
          bounds: { left: 20, top: 1850, right: 180, bottom: 2010 },
          children: [],
        },
        {
          id: 'p2',
          className: 'android.view.View',
          contentDesc: 'View image',
          clickable: true,
          editable: false,
          scrollable: false,
          bounds: { left: 200, top: 1850, right: 360, bottom: 2010 },
          children: [],
        },
        {
          id: 'send',
          className: 'android.widget.Button',
          resourceId: 'hatch-send-button',
          contentDesc: 'Send message',
          clickable: true,
          editable: false,
          scrollable: false,
          bounds: { left: 912, top: 2028, right: 1038, bottom: 2154 },
          children: [],
        },
      ],
    };
    assert.deepEqual(countUploadedAttachmentPreviews(composerWithPreviews), {
      previewCount: 2,
      hasSendButton: true,
    });
  });

  it('auto-foregrounds Muse when screenState starts as APP_NOT_FOREGROUND', async () => {
    const driver = new MockEmulatorDriver();
    driver.screenState = 'APP_NOT_FOREGROUND';
    let foregroundCalls = 0;

    const engine = new ShimEngine({
      driver,
      selectorRegistry: loadSelectorRegistry(),
      stabilizeMs: 40,
      pollIntervalMs: 10,
      submitTimeoutMs: 500,
      humanPollIntervalMs: 20,
      copySettleMs: 10,
      captureVoiceClips: false,
      foregroundAppFn: async () => {
        foregroundCalls++;
        driver.screenState = 'READY';
      },
    });

    driver.onSend = () => {
      driver.isGenerating = true;
      setTimeout(() => {
        driver.assistantText = 'Back in front!';
        driver.isGenerating = false;
      }, 20);
    };

    await engine.createSession({ sessionId: 's_fg' });
    const events: TurnStreamEvent[] = [];
    await engine.submitTurn('s_fg', { text: 'hello' }, (e) => events.push(e));

    assert.equal(foregroundCalls, 1);
    assert.ok(events.some((e) => e.type === 'turn.status' && e.message.includes('bringing Muse back')));
    const done = events.find((e) => e.type === 'turn.done');
    assert.ok(done && done.type === 'turn.done');
    assert.equal(done.fullMarkdown, 'Back in front!');
  });

  it('hasContextMenuOpen prevents blind KEYCODE_BACK from exiting Muse when no context menu opened', () => {
    const plainChatTree: UiNode = {
      id: 'root',
      className: 'android.widget.FrameLayout',
      clickable: false,
      editable: false,
      scrollable: false,
      bounds: { left: 0, top: 0, right: 1080, bottom: 2400 },
      children: [
        {
          id: 'composer',
          className: 'android.widget.EditText',
          resourceId: 'hatch-message-input',
          clickable: true,
          editable: true,
          scrollable: false,
          bounds: { left: 158, top: 2027, right: 906, bottom: 2153 },
          children: [],
        },
      ],
    };
    assert.equal(hasContextMenuOpen(plainChatTree), false);

    const openMenuTree: UiNode = {
      ...plainChatTree,
      children: [
        ...plainChatTree.children,
        {
          id: 'reply_btn',
          className: 'android.widget.TextView',
          text: 'Reply',
          clickable: true,
          editable: false,
          scrollable: false,
          bounds: { left: 100, top: 400, right: 300, bottom: 460 },
          children: [],
        },
      ],
    };
    assert.equal(hasContextMenuOpen(openMenuTree), true);
  });

  it('recovers proactive/async Muse messages posted while idle between turns instead of swallowing them', async () => {
    const driver = new MockEmulatorDriver();
    const bubbles: string[] = [];
    const baseDump = driver.dumpTree.bind(driver);
    driver.dumpTree = async () => {
      const t = await baseDump();
      t.children = t.children.filter((c) => c.id !== 'assistant_msg');
      for (let idx = 0; idx < bubbles.length; idx++) {
        t.children.unshift({
          id: `asst_${idx}`,
          className: 'android.widget.TextView',
          resourceId: 'com.facebook.aura:id/assistant_message',
          text: bubbles[idx]!,
          clickable: false,
          editable: false,
          scrollable: false,
          bounds: { left: 84, top: 200 + idx * 200, right: 917, bottom: 350 + idx * 200 },
          children: [],
        });
      }
      // Keep tree order oldest -> newest
      const assts = t.children.filter((c) => c.id.startsWith('asst_')).reverse();
      const rest = t.children.filter((c) => !c.id.startsWith('asst_'));
      t.children = [...assts, ...rest];
      return t;
    };

    const engine = new ShimEngine({
      driver,
      selectorRegistry: loadSelectorRegistry(),
      stabilizeMs: 40,
      pollIntervalMs: 10,
      submitTimeoutMs: 500,
      humanPollIntervalMs: 20,
      copySettleMs: 10,
      captureVoiceClips: false,
    });

    await engine.createSession({ sessionId: 's_proactive' });

    // Turn 1 completes normally.
    driver.onSend = () => {
      driver.isGenerating = true;
      setTimeout(() => {
        bubbles.push('First turn reply.');
        driver.assistantText = 'First turn reply.';
        driver.isGenerating = false;
      }, 20);
    };
    const ev1: TurnStreamEvent[] = [];
    await engine.submitTurn('s_proactive', { text: 'Turn 1' }, (e) => ev1.push(e));
    assert.equal(
      (ev1.find((e) => e.type === 'turn.done') as Extract<TurnStreamEvent, { type: 'turn.done' }>)
        .fullMarkdown,
      'First turn reply.',
    );

    // While idle, Muse's background sub-agent posts an unsolicited follow-up bubble.
    bubbles.push('Background doc updated — one question for you!');
    const unseen = await engine.getUnseenMessages('s_proactive');
    assert.deepEqual(unseen.messages, ['Background doc updated — one question for you!']);

    // Turn 2 surfaces the missed proactive bubble instead of silently absorbing it into baseline.
    driver.onSend = () => {
      driver.isGenerating = true;
      setTimeout(() => {
        bubbles.push('Second turn reply.');
        driver.assistantText = 'Second turn reply.';
        driver.isGenerating = false;
      }, 20);
    };
    const ev2: TurnStreamEvent[] = [];
    await engine.submitTurn('s_proactive', { text: 'Turn 2' }, (e) => ev2.push(e));
    assert.ok(
      ev2.some(
        (e) =>
          e.type === 'turn.status' &&
          e.message.includes('Recovered 1 proactive Muse update'),
      ),
    );
    const done2 = ev2.find((e) => e.type === 'turn.done') as Extract<
      TurnStreamEvent,
      { type: 'turn.done' }
    >;
    assert.match(done2.fullMarkdown, /Muse proactive update posted while idle/);
    assert.match(done2.fullMarkdown, /Background doc updated — one question for you!/);
    assert.match(done2.fullMarkdown, /Second turn reply\./);
  });
});
