import type {
  DriverMode,
  ScreenState,
  SelectorChain,
  UiNode,
} from '@muse-hands/shared';

/**
 * Unified abstraction implemented by:
 *  - Mode A: AdbUiAutomatorDriver (zero-APK bootstrap over adb exec-out)
 *  - Mode B: A11yBridgeDriver (event-driven WebSocket over adb forward to muse-a11y-bridge.apk)
 */
export interface EmulatorDriver {
  readonly mode: DriverMode;
  connect(serial: string): Promise<void>;
  disconnect(): Promise<void>;

  getForegroundApp(): Promise<{
    packageName: string;
    activity: string;
    versionCode: number | null;
  }>;

  detectScreenState(): Promise<ScreenState>;
  dumpTree(): Promise<UiNode>;
  findNode(chain: SelectorChain): Promise<UiNode | null>;

  click(node: UiNode): Promise<void>;
  setTextOrPaste(node: UiNode, text: string): Promise<void>;
  readClipboard(): Promise<string>;

  watchTextDeltas(
    containerChain: SelectorChain,
    onSnapshot: (text: string) => void,
    signal: AbortSignal,
  ): Promise<void>;

  pushAttachment(localPath: string, remoteFilename: string): Promise<string>;
  pullFile(remotePath: string, localPath: string): Promise<void>;
  screenshot(): Promise<Buffer>;
}
