import fs from 'node:fs';
import path from 'node:path';
import type { ToolDescriptor } from '@muse-hands/hands-runtime';

/**
 * Builds the Turn-1 Tool Protocol Preamble injected into each new Muse thread.
 * Explicitly separates local workstation actions (<hands_call>) from Muse's cloud VM.
 */
export interface PreambleContext {
  museAnchorTag: string;
  workspaceRoot: string;
  platform: NodeJS.Platform;
  shell: string;
  gitBranch?: string;
  toolCatalogPrompt: string;
}

export function defaultShellForPlatform(platform: NodeJS.Platform): string {
  if (platform === 'win32') {
    return process.env.COMSPEC?.toLowerCase().includes('pwsh') ? 'pwsh' : 'pwsh (fallback: cmd)';
  }
  return process.env.SHELL || '/bin/bash';
}

/**
 * Zero-spawn git branch detection that works cleanly in standard repos and git worktrees.
 */
export function detectGitBranch(workspaceRoot: string): string | undefined {
  let current = path.resolve(workspaceRoot);
  for (let depth = 0; depth < 16; depth++) {
    const dotGit = path.join(current, '.git');
    try {
      const stat = fs.statSync(dotGit);
      let gitDir = dotGit;
      if (stat.isFile()) {
        const content = fs.readFileSync(dotGit, 'utf8');
        const match = /^gitdir:\s*(.+)$/im.exec(content);
        if (!match) return undefined;
        gitDir = path.resolve(current, match[1].trim());
      }
      const headPath = path.join(gitDir, 'HEAD');
      if (!fs.existsSync(headPath)) return undefined;
      const head = fs.readFileSync(headPath, 'utf8').trim();
      const refMatch = /^ref:\s*refs\/heads\/(.+)$/.exec(head);
      if (refMatch) return refMatch[1].trim();
      if (/^[0-9a-f]{7,40}$/i.test(head)) return head.slice(0, 8);
      return undefined;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }
  return undefined;
}

interface CompactSchemaProperty {
  type?: string;
  description?: string;
}

function summarizeSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const properties = schema.properties;
  const required = Array.isArray(schema.required) ? schema.required : [];
  if (!properties || typeof properties !== 'object' || Array.isArray(properties)) {
    return schema;
  }
  const compactProps: Record<string, unknown> = {};
  for (const [key, rawDef] of Object.entries(properties as Record<string, unknown>)) {
    if (rawDef && typeof rawDef === 'object' && !Array.isArray(rawDef)) {
      const def = rawDef as CompactSchemaProperty;
      compactProps[key] = def.type ?? 'any';
    } else {
      compactProps[key] = 'any';
    }
  }
  return required.length > 0
    ? { args: compactProps, required }
    : { args: compactProps };
}

function compactDescription(desc: string, maxChars = 120): string {
  const singleLine = desc.replace(/\s+/g, ' ').trim();
  if (singleLine.length <= maxChars) return singleLine;
  return `${singleLine.slice(0, maxChars - 3).trimEnd()}...`;
}

/**
 * Formats a compact line-delimited JSON tool catalog for the Turn-1 preamble
 * so T3 Code context handoffs + tool schemas fit comfortably inline.
 */
export function formatToolCatalog(tools: ToolDescriptor[]): string {
  return tools
    .map((tool) =>
      JSON.stringify({
        tool: tool.name,
        ...(tool.mutating ? { mutating: true } : {}),
        description: compactDescription(tool.description),
        ...summarizeSchema(tool.inputSchema),
      }),
    )
    .join('\n');
}

/**
 * Builds a crisp, compact Turn-1 Tool Protocol Preamble injected before the user's first message.
 */
export function buildSessionPreamble(ctx: PreambleContext): string {
  const branch = ctx.gitBranch || 'unknown';
  return [
    `${ctx.museAnchorTag} Local Coding Session — Tool Protocol Preamble`,
    `ENV: root=${ctx.workspaceRoot} | os=${ctx.platform} | shell=${ctx.shell} | branch=${branch}`,
    'BOUNDARY (LOCAL WORKSTATION vs. MUSE CLOUD VM): ALL local repo reads, searches, edits, git commands, builds, and tests MUST run locally via <hands_call>. NEVER create/edit repo files inside Muse\'s cloud VM unless explicitly asked.',
    'WIRE FORMAT: Emit optional brief thought + one or more <hands_call> blocks, then STOP immediately:',
    '<hands_call id="c1">{"tool": "fs_grep", "args": {"pattern": "TODO"}}</hands_call>',
    'RULES: Batch independent read-only calls in a single reply (executed in parallel). Never fake <hands_result>. Mutating tools run sequentially and may require user approval. Fix any <hands_error> immediately. Images attached to user messages are uploaded natively into this chat—inspect them directly with your own eyes instead of calling an external VLM. When finished, reply with prose only (no <hands_call>).',
    'TOOLS:',
    ctx.toolCatalogPrompt,
    '---',
    'USER REQUEST:',
  ].join('\n');
}
