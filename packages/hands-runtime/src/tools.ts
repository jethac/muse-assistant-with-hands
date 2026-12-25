import type {
  HandsToolCall,
  HandsToolResult,
  PermissionDecision,
  PermissionPolicy,
  WorkspaceBundle,
} from '@muse-hands/shared';

export interface PermissionRequest {
  call: HandsToolCall;
  summary: string;
  unifiedDiff?: string;
  commandPreview?: string;
}

export type PermissionCallback = (req: PermissionRequest) => Promise<PermissionDecision>;

export interface HandsRuntimeOptions {
  workspaceRoot: string;
  policy?: PermissionPolicy;
  redactSecrets?: boolean;
  maxResultChars?: number;
  shellTimeoutMs?: number;
  onRequestPermission?: PermissionCallback;
}

export interface ToolDescriptor {
  name: string;
  mutating: boolean;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface PullBundleOptions {
  maxTotalBytes?: number;
  maxFileBytes?: number;
  includePatterns?: string[];
}

export interface ApplyPatchResult {
  applied: boolean;
  filesTouched: string[];
  summary: string;
  unifiedDiff: string;
  denied?: boolean;
  error?: string;
}

/**
 * Local "Hands" tool execution engine — strictly jailed to `workspaceRoot`.
 */
export interface HandsRuntime {
  readonly workspaceRoot: string;
  readonly policy: PermissionPolicy;
  listTools(): ToolDescriptor[];
  execute(call: HandsToolCall, signal?: AbortSignal): Promise<HandsToolResult>;
  pullWorkspaceBundle(options?: PullBundleOptions): Promise<WorkspaceBundle>;
  pushWorkspacePatch(unifiedDiff: string, signal?: AbortSignal): Promise<ApplyPatchResult>;
}
