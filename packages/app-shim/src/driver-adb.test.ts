import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AdbClient, type ExecResult } from './adb.js';
import {
  AdbUiAutomatorDriver,
  decodeXmlEntities,
  parseBounds,
  parseUiAutomatorXml,
} from './driver-adb.js';

const SAMPLE_XML = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node index="0" text="" resource-id="" class="android.widget.FrameLayout" clickable="false" scrollable="false" bounds="[0,0][1080,2400]">
    <node index="0" text="Hello &amp; welcome &lt;world&gt; &#x2713;" resource-id="com.facebook.aura:id/msg_1" class="android.widget.TextView" content-desc="" clickable="false" scrollable="false" bounds="[40,300][980,500]" />
    <node index="1" text="" resource-id="com.facebook.aura:id/composer" class="android.widget.EditText" content-desc="Ask Muse" clickable="true" scrollable="false" bounds="[40,2100][900,2260]" />
    <node index="2" text="" resource-id="com.facebook.aura:id/send" class="android.widget.ImageButton" content-desc="Send message" clickable="true" scrollable="false" bounds="[920,2100][1040,2260]" />
  </node>
</hierarchy>
UI hierchary dumped to: /dev/tty`;

describe('parseUiAutomatorXml', () => {
  it('decodes XML entities and bounds accurately', () => {
    assert.equal(decodeXmlEntities('a &amp; b &lt;c&gt; &quot;d&quot; &#65; &#x42;'), 'a & b <c> "d" A B');
    assert.deepEqual(parseBounds('[10,20][300,400]'), {
      left: 10,
      top: 20,
      right: 300,
      bottom: 400,
    });
  });

  it('parses hierarchy XML ignoring trailing uiautomator noise', () => {
    const root = parseUiAutomatorXml(SAMPLE_XML);
    assert.equal(root.className, 'android.widget.FrameLayout');
    assert.equal(root.children.length, 3);
    assert.equal(root.children[0]?.text, 'Hello & welcome <world> ✓');
    assert.equal(root.children[0]?.resourceId, 'com.facebook.aura:id/msg_1');
    assert.equal(root.children[1]?.editable, true);
    assert.equal(root.children[2]?.contentDesc, 'Send message');
    assert.equal(root.children[2]?.clickable, true);
  });
});

describe('AdbUiAutomatorDriver', () => {
  it('connects, dumps tree, taps center bounds, and pastes text', async () => {
    const commands: string[][] = [];
    const adb = new AdbClient({
      adbPath: 'adb',
      execFn: async (_file, args): Promise<ExecResult> => {
        commands.push(args);
        if (args.includes('devices')) {
          return {
            stdout: Buffer.from('List of devices attached\nemulator-5554 device\n'),
            stderr: '',
            exitCode: 0,
          };
        }
        if (args.includes('uiautomator')) {
          return { stdout: Buffer.from(SAMPLE_XML), stderr: '', exitCode: 0 };
        }
        if (args.includes('package')) {
          return { stdout: Buffer.from('versionCode=500\n'), stderr: '', exitCode: 0 };
        }
        if (args.includes('displays')) {
          return {
            stdout: Buffer.from('mCurrentFocus=Window{1 u0 com.facebook.aura/.MainActivity}\n'),
            stderr: '',
            exitCode: 0,
          };
        }
        if (args.includes('get-text')) {
          return { stdout: Buffer.from('clipboard-markdown\n'), stderr: '', exitCode: 0 };
        }
        return { stdout: Buffer.from(''), stderr: '', exitCode: 0 };
      },
    });

    const driver = new AdbUiAutomatorDriver({ adb });
    await driver.connect('emulator-5554');
    assert.equal(await driver.detectScreenState(), 'READY');

    const tree = await driver.dumpTree();
    const sendBtn = tree.children[2]!;
    await driver.click(sendBtn);
    assert.ok(commands.some((c) => c.includes('tap') && c.includes('980') && c.includes('2180')));

    await driver.setTextOrPaste(tree.children[1]!, 'hello world');
    assert.ok(commands.some((c) => c.some((part) => part.includes('cmd clipboard set-text'))));
    assert.ok(commands.some((c) => c.includes('keyevent') && c.includes('279')));

    assert.equal(await driver.readClipboard(), 'clipboard-markdown');
    await driver.disconnect();
  });
});
