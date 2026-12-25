import {
  formatHandsErrors,
  formatHandsResults,
  parseHandsCalls,
  type CapturedVoiceClip,
  type HandsToolCall,
  type HandsToolResult,
  type TurnAttachment,
} from '@muse-hands/shared';
import type { HandsRuntime, ToolDescriptor } from '@muse-hands/hands-runtime';
import {
  buildSessionPreamble,
  defaultShellForPlatform,
  detectGitBranch,
  formatToolCatalog,
  type PreambleContext,
} from './preamble.js';
import type { ShimClientLike } from './shim-client.js';

export type { PreambleContext };

export interface ParsedAssistantReply {
  /** Narrative prose outside <hands_call> blocks */
  prose: string;
  /** Validated tool invocations to run locally */
  toolCalls: HandsToolCall[];
  /** Malformed blocks that trigger automatic <hands_error> self-repair */
  parseErrors: Array<{ rawBlock: string; reason: string }>;
}

export interface AgentLoopConfig {
  shimBaseUrl: string;
  maxToolRounds: number;
  maxRepairRetries: number;
  maxPromptCharsInline: number;
}

export interface AcpLoopCallbacks {
  onAssistantDelta(chunk: string): void;
  onToolCallStarted(call: HandsToolCall): void;
  onToolCallFinished(result: HandsToolResult): void;
  onHumanRequired(reason: string, message: string): void;
  onStatus?(message: string): void;
}

export type StopReason = 'end_turn' | 'cancelled' | 'max_turn_requests';

export interface AgentLoopResult {
  stopReason: StopReason;
  finalText: string;
  toolRounds: number;
  repairRetries: number;
  turnCount: number;
}

export interface AgentLoopOptions {
  shimClient: ShimClientLike;
  runtime: HandsRuntime;
  museSessionId: string;
  museAnchorTag: string;
  config: Partial<AgentLoopConfig> & Pick<AgentLoopConfig, 'shimBaseUrl'>;
  platform?: NodeJS.Platform;
  shell?: string;
  gitBranch?: string;
  hasSentPreamble?: boolean;
  callbacks?: Partial<AcpLoopCallbacks>;
}

export const DEFAULT_MAX_TOOL_ROUNDS = 25;
export const DEFAULT_MAX_REPAIR_RETRIES = 2;
export const DEFAULT_MAX_PROMPT_CHARS_INLINE = 12_000;

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (err && typeof err === 'object') {
    const name = (err as { name?: string }).name;
    if (name === 'AbortError') return true;
  }
  return false;
}

function truncateMiddle(text: string, maxChars: number): string {
  if (maxChars <= 0) return '';
  if (text.length <= maxChars) return text;
  const marker = `\n... [truncated ${text.length - maxChars} chars] ...\n`;
  if (maxChars <= marker.length + 16) {
    return text.slice(0, maxChars);
  }
  const head = Math.floor((maxChars - marker.length) * 0.65);
  const tail = maxChars - marker.length - head;
  return `${text.slice(0, head)}${marker}${text.slice(text.length - tail)}`;
}

/**
 * Streaming filter that passes assistant prose through immediately while suppressing
 * `<hands_call ...>...</hands_call>` blocks (and optional wrapping markdown fences)
 * even when tag boundaries are split across arbitrary delta chunks.
 */
export class HandsCallStreamFilter {
  private state:
    | 'prose'
    | 'maybe_tag'
    | 'maybe_fence'
    | 'in_call'
    | 'after_call_fence'
    | 'after_call_newline' = 'prose';
  private buffer = '';
  private openedWithFence = false;

  push(chunk: string): string {
    if (!chunk) return '';
    let out = '';
    for (let i = 0; i < chunk.length; i++) {
      out += this.step(chunk[i]!);
    }
    return out;
  }

  flush(): string {
    if (this.state === 'in_call' || this.state === 'after_call_newline') {
      this.buffer = '';
      this.openedWithFence = false;
      this.state = 'prose';
      return '';
    }
    const rest = this.buffer;
    this.buffer = '';
    this.openedWithFence = false;
    this.state = 'prose';
    return rest;
  }

  private step(ch: string): string {
    if (this.state === 'prose') {
      if (ch === '<') {
        this.state = 'maybe_tag';
        this.buffer = '<';
        this.openedWithFence = false;
        return '';
      }
      if (ch === '`') {
        this.state = 'maybe_fence';
        this.buffer = '`';
        return '';
      }
      return ch;
    }

    if (this.state === 'maybe_tag') {
      const candidate = this.buffer + ch;
      const lower = candidate.toLowerCase();
      const target = '<hands_call';

      if (candidate.length <= target.length) {
        if (target.startsWith(lower)) {
          this.buffer = candidate;
          return '';
        }
        const flushed = this.buffer;
        this.buffer = '';
        this.state = 'prose';
        return flushed + this.step(ch);
      }

      if (/[\s>]/.test(ch)) {
        this.state = 'in_call';
        this.buffer = '';
        this.openedWithFence = false;
        return '';
      }

      const flushed = this.buffer;
      this.buffer = '';
      this.state = 'prose';
      return flushed + this.step(ch);
    }

    if (this.state === 'maybe_fence') {
      const candidate = this.buffer + ch;
      if (candidate.length <= 3) {
        if ('```'.startsWith(candidate)) {
          this.buffer = candidate;
          return '';
        }
        const flushed = this.buffer;
        this.buffer = '';
        this.state = 'prose';
        return flushed + this.step(ch);
      }

      const nlIdx = candidate.indexOf('\n');
      if (nlIdx === -1) {
        if (/^```(?:x(?:m(?:l)?)?|j(?:s(?:o(?:n)?)?)?)?[ \t]*\r?$/i.test(candidate)) {
          this.buffer = candidate;
          return '';
        }
        const flushed = this.buffer;
        this.buffer = '';
        this.state = 'prose';
        return flushed + this.step(ch);
      }

      const headerLine = candidate.slice(0, nlIdx + 1);
      if (!/^```(?:xml|json)?[ \t]*\r?\n$/i.test(headerLine)) {
        const flushed = this.buffer;
        this.buffer = '';
        this.state = 'prose';
        return flushed + this.step(ch);
      }

      const afterNl = candidate.slice(nlIdx + 1);
      const target = '<hands_call';
      if (afterNl.length <= target.length) {
        if (target.startsWith(afterNl.toLowerCase())) {
          this.buffer = candidate;
          return '';
        }
        const flushed = this.buffer;
        this.buffer = '';
        this.state = 'prose';
        return flushed + this.step(ch);
      }

      if (/[\s>]/.test(ch)) {
        this.state = 'in_call';
        this.buffer = '';
        this.openedWithFence = true;
        return '';
      }

      const flushed = this.buffer;
      this.buffer = '';
      this.state = 'prose';
      return flushed + this.step(ch);
    }

    if (this.state === 'in_call') {
      this.buffer += ch;
      if (this.buffer.length > 24) {
        this.buffer = this.buffer.slice(-24);
      }
      if (this.buffer.toLowerCase().endsWith('</hands_call>')) {
        this.buffer = '';
        this.state = this.openedWithFence ? 'after_call_fence' : 'after_call_newline';
      }
      return '';
    }

    if (this.state === 'after_call_fence') {
      const candidate = this.buffer + ch;
      const targets = ['\n```', '\r\n```'];
      if (targets.includes(candidate)) {
        this.buffer = '';
        this.openedWithFence = false;
        this.state = 'after_call_newline';
        return '';
      }
      if (targets.some((t) => t.startsWith(candidate))) {
        this.buffer = candidate;
        return '';
      }
      const flushed = this.buffer;
      this.buffer = '';
      this.openedWithFence = false;
      this.state = 'prose';
      return flushed + this.step(ch);
    }

    // state === 'after_call_newline': consume a single trailing CR/LF right after a hidden block.
    if (this.buffer === '' && ch === '\r') {
      this.buffer = '\r';
      return '';
    }
    if (ch === '\n') {
      this.buffer = '';
      this.state = 'prose';
      return '';
    }
    const flushed = this.buffer;
    this.buffer = '';
    this.state = 'prose';
    return flushed + this.step(ch);
  }
}

/**
 * Keeps the consolidated `<hands_result>` payload within `maxChars` while preserving valid XML framing.
 */
export function budgetFormattedResults(
  results: HandsToolResult[],
  maxChars: number,
): string {
  const full = formatHandsResults(results);
  if (full.length <= maxChars || results.length === 0) return full;

  const overhead = results.reduce((acc, r) => {
    const empty = formatHandsResults([{ ...r, output: '', truncated: true }]);
    return acc + empty.length + 2;
  }, 0);
  const perResultBudget = Math.max(
    64,
    Math.floor((maxChars - overhead) / results.length),
  );

  const budgeted: HandsToolResult[] = results.map((r) => {
    if (r.output.length <= perResultBudget) return r;
    return {
      ...r,
      truncated: true,
      output: truncateMiddle(r.output, perResultBudget),
    };
  });

  const formatted = formatHandsResults(budgeted);
  return formatted.length <= maxChars ? formatted : truncateMiddle(formatted, maxChars);
}

/**
 * On Turn 2+ / resumed turns, T3 Code may re-inject large static `<t3_code_instructions>`
 * and `<pull_request_linking>` blocks that Muse already has in its thread history.
 * Strip those repeated boilerplate blocks when non-empty prompt content remains so
 * resumed/delegated-wakeup prompts stay compact inside Muse's mobile composer.
 */
export function stripRepeatedHarnessBoilerplate(prompt: string): string {
  const stripped = prompt
    .replace(/<t3_code_instructions>[\s\S]*?<\/t3_code_instructions>\s*/gi, '')
    .replace(/<pull_request_linking>[\s\S]*?<\/pull_request_linking>\s*/gi, '')
    .trim();
  return stripped.length > 0 ? stripped : prompt;
}

/**
 * Formats captured Muse voice clips as T3 Code inline Markdown audio embeds.
 */
export function formatVoiceClipMarkdown(clips: CapturedVoiceClip[]): string {
  return clips
    .map((clip, idx) => {
      const label = clip.durationLabel
        ? `Muse voice (${clip.durationLabel})`
        : clips.length > 1
          ? `Muse voice ${idx + 1}`
          : 'Muse voice';
      const normalizedPath = clip.filePath.replace(/\\/g, '/');
      return `![${label}](${normalizedPath})`;
    })
    .join('\n\n');
}

function normalizeMarkdownDestinationPath(dest: string): string {
  const trimmed = dest.trim();
  const unwrapped =
    trimmed.startsWith('<') && trimmed.endsWith('>') ? trimmed.slice(1, -1) : trimmed;
  // Normalize `/C:/...` -> `C:/...` and backslashes -> forward slashes
  return unwrapped.replace(/^\/([A-Za-z]:[\\/])/, '$1').replace(/\\/g, '/');
}

/**
 * When live streaming comes from Muse's Android Accessibility tree (`a11y_tree`),
 * Compose renders Markdown `![alt](path)` embeds as silent ImageViews and strips
 * `(path)` targets from `[label](path)` links. Once `turn.done` delivers the
 * lossless raw Markdown (via `clipboard_copy`), extract any media embeds and local
 * file links missing from the streamed prose so T3 Code renders them inline.
 */
export function extractMissingMarkdownMediaAndLinks(
  streamedProse: string,
  fullMarkdown: string,
): string {
  if (!fullMarkdown) return '';
  const streamedNormalized = streamedProse.replace(/\\/g, '/').toLowerCase();
  const recovered: string[] = [];
  const seenPaths = new Set<string>();

  // 1. Markdown media embeds: ![alt](dest)
  const embedRe = /!\[([^\]]*)\]\((<[^>]+>|[^)\s]+)(?:\s+"[^"]*")?\)/g;
  let m: RegExpExecArray | null;
  while ((m = embedRe.exec(fullMarkdown)) !== null) {
    const alt = m[1] ?? '';
    const normDest = normalizeMarkdownDestinationPath(m[2] ?? '');
    if (!normDest) continue;
    const key = normDest.toLowerCase();
    if (seenPaths.has(key) || streamedNormalized.includes(key)) continue;
    seenPaths.add(key);
    recovered.push(`![${alt}](${normDest})`);
  }

  // 2. Local file links whose destination wasn't streamed or already embedded above
  const linkRe = /(?<!!)\[([^\]]+)\]\((<[^>]+>|[^)\s]+)(?:\s+"[^"]*")?\)/g;
  while ((m = linkRe.exec(fullMarkdown)) !== null) {
    const label = m[1] ?? '';
    const rawDest = m[2] ?? '';
    const normDest = normalizeMarkdownDestinationPath(rawDest);
    if (!/^(?:[A-Za-z]:\/|file:\/\/\/|\/(?:Users|home|tmp|var|mnt|Volumes|workspace))/i.test(normDest)) {
      continue;
    }
    const key = normDest.toLowerCase();
    if (seenPaths.has(key) || streamedNormalized.includes(key)) continue;
    seenPaths.add(key);
    recovered.push(`[${label}](${normDest})`);
  }

  return recovered.join('\n\n');
}

/**
 * Runs the ReAct tool loop between `muse-shim` and a workspace-jailed `HandsRuntime`.
 */
export class AgentLoop {
  readonly config: AgentLoopConfig;
  private readonly shimClient: ShimClientLike;
  private readonly runtime: HandsRuntime;
  private readonly museSessionId: string;
  private readonly museAnchorTag: string;
  private readonly platform: NodeJS.Platform;
  private readonly shell: string;
  private readonly gitBranch?: string;
  private readonly callbacks: AcpLoopCallbacks;
  private preambleSent: boolean;

  constructor(options: AgentLoopOptions) {
    this.shimClient = options.shimClient;
    this.runtime = options.runtime;
    this.museSessionId = options.museSessionId;
    this.museAnchorTag = options.museAnchorTag;
    this.platform = options.platform ?? process.platform;
    this.shell = options.shell ?? defaultShellForPlatform(this.platform);
    this.gitBranch = options.gitBranch ?? detectGitBranch(this.runtime.workspaceRoot);
    this.preambleSent = options.hasSentPreamble ?? false;

    this.config = {
      shimBaseUrl: options.config.shimBaseUrl,
      maxToolRounds: options.config.maxToolRounds ?? DEFAULT_MAX_TOOL_ROUNDS,
      maxRepairRetries: options.config.maxRepairRetries ?? DEFAULT_MAX_REPAIR_RETRIES,
      maxPromptCharsInline:
        options.config.maxPromptCharsInline ?? DEFAULT_MAX_PROMPT_CHARS_INLINE,
    };

    this.callbacks = {
      onAssistantDelta: options.callbacks?.onAssistantDelta ?? (() => {}),
      onToolCallStarted: options.callbacks?.onToolCallStarted ?? (() => {}),
      onToolCallFinished: options.callbacks?.onToolCallFinished ?? (() => {}),
      onHumanRequired: options.callbacks?.onHumanRequired ?? (() => {}),
    };
  }

  hasSentPreamble(): boolean {
    return this.preambleSent;
  }

  private buildInitialPrompt(userPrompt: string): string {
    if (this.preambleSent) return stripRepeatedHarnessBoilerplate(userPrompt);
    const tools = this.runtime.listTools();
    const preamble = buildSessionPreamble({
      museAnchorTag: this.museAnchorTag,
      workspaceRoot: this.runtime.workspaceRoot,
      platform: this.platform,
      shell: this.shell,
      gitBranch: this.gitBranch,
      toolCatalogPrompt: formatToolCatalog(tools),
    });
    return `${preamble}\n${userPrompt}`;
  }

  private async cancelShimBestEffort(): Promise<void> {
    try {
      await this.shimClient.cancelTurn(this.museSessionId);
    } catch {
      // Best-effort cancellation: never mask the abort outcome.
    }
  }

  private async executeBatch(
    calls: HandsToolCall[],
    toolIndex: Map<string, ToolDescriptor>,
    signal?: AbortSignal,
  ): Promise<HandsToolResult[] | null> {
    const readOnlyEntries: Array<{ index: number; call: HandsToolCall }> = [];
    const mutatingEntries: Array<{ index: number; call: HandsToolCall }> = [];

    for (let i = 0; i < calls.length; i++) {
      const call = calls[i];
      const descriptor = toolIndex.get(call.tool);
      if (descriptor?.mutating) {
        mutatingEntries.push({ index: i, call });
      } else {
        readOnlyEntries.push({ index: i, call });
      }
    }

    const orderedResults = new Array<HandsToolResult>(calls.length);

    // Execute independent read-only calls concurrently.
    if (readOnlyEntries.length > 0) {
      if (signal?.aborted) return null;
      await Promise.all(
        readOnlyEntries.map(async ({ index, call }) => {
          this.callbacks.onToolCallStarted(call);
          try {
            const result = await this.runtime.execute(call, signal);
            orderedResults[index] = result;
            this.callbacks.onToolCallFinished(result);
          } catch (err) {
            if (isAbortError(err, signal)) throw err;
            const errorResult: HandsToolResult = {
              id: call.id,
              tool: call.tool,
              status: 'error',
              output: `Tool execution failed: ${err instanceof Error ? err.message : String(err)}`,
            };
            orderedResults[index] = errorResult;
            this.callbacks.onToolCallFinished(errorResult);
          }
        }),
      );
    }

    // Execute mutating calls sequentially so approvals and edits remain deterministic.
    for (const { index, call } of mutatingEntries) {
      if (signal?.aborted) return null;
      this.callbacks.onToolCallStarted(call);
      try {
        const result = await this.runtime.execute(call, signal);
        orderedResults[index] = result;
        this.callbacks.onToolCallFinished(result);
      } catch (err) {
        if (isAbortError(err, signal)) return null;
        const errorResult: HandsToolResult = {
          id: call.id,
          tool: call.tool,
          status: 'error',
          output: `Tool execution failed: ${err instanceof Error ? err.message : String(err)}`,
        };
        orderedResults[index] = errorResult;
        this.callbacks.onToolCallFinished(errorResult);
      }
    }

    return orderedResults;
  }

  async run(
    userPrompt: string,
    signal?: AbortSignal,
    overrideCallbacks?: Partial<AcpLoopCallbacks>,
    initialAttachments?: TurnAttachment[],
  ): Promise<AgentLoopResult> {
    const callbacks: AcpLoopCallbacks = {
      onAssistantDelta:
        overrideCallbacks?.onAssistantDelta ?? this.callbacks.onAssistantDelta,
      onToolCallStarted:
        overrideCallbacks?.onToolCallStarted ?? this.callbacks.onToolCallStarted,
      onToolCallFinished:
        overrideCallbacks?.onToolCallFinished ?? this.callbacks.onToolCallFinished,
      onHumanRequired:
        overrideCallbacks?.onHumanRequired ?? this.callbacks.onHumanRequired,
      onStatus: overrideCallbacks?.onStatus ?? this.callbacks.onStatus,
    };

    const previousCallbacks = { ...this.callbacks };
    Object.assign(this.callbacks, callbacks);

    let toolRounds = 0;
    let repairRetries = 0;
    let emptyResponseRetries = 0;
    let turnCount = 0;
    let nextMessage = this.buildInitialPrompt(userPrompt);
    let pendingAttachments = initialAttachments ? [...initialAttachments] : [];
    const toolIndex = new Map<string, ToolDescriptor>(
      this.runtime.listTools().map((t) => [t.name, t]),
    );

    try {
      while (true) {
        if (signal?.aborted) {
          await this.cancelShimBestEffort();
          return {
            stopReason: 'cancelled',
            finalText: '',
            toolRounds,
            repairRetries,
            turnCount,
          };
        }

        turnCount++;
        let fullMarkdown = '';
        let streamedProseChars = 0;
        let streamedProseText = '';
        let receivedDone = false;
        let voiceClips: CapturedVoiceClip[] = [];
        const streamFilter = new HandsCallStreamFilter();

        const emitProse = (text: string): void => {
          if (!text) return;
          streamedProseChars += text.length;
          streamedProseText += text;
          callbacks.onAssistantDelta(text);
        };

        let emptyResponseRetryNeeded = false;
        const turnAttachments = pendingAttachments;
        pendingAttachments = [];
        try {
          for await (const event of this.shimClient.submitTurn(
            this.museSessionId,
            {
              text: nextMessage,
              ...(turnAttachments.length > 0 ? { attachments: turnAttachments } : {}),
            },
            signal,
          )) {
            if (event.type === 'turn.delta') {
              if (event.textDelta) {
                fullMarkdown += event.textDelta;
                emitProse(streamFilter.push(event.textDelta));
              }
            } else if (event.type === 'turn.status') {
              callbacks.onStatus?.(event.message);
            } else if (event.type === 'turn.human_required') {
              callbacks.onHumanRequired(event.reason, event.message);
            } else if (event.type === 'turn.done') {
              receivedDone = true;
              if (event.fullMarkdown || !fullMarkdown) {
                fullMarkdown = event.fullMarkdown;
              }
              if (event.voiceClips && event.voiceClips.length > 0) {
                voiceClips = event.voiceClips;
              }
              this.preambleSent = true;
            } else if (event.type === 'turn.error') {
              if (
                event.code === 'EMPTY_RESPONSE' &&
                event.retryable &&
                emptyResponseRetries < 1 &&
                streamedProseChars === 0
              ) {
                emptyResponseRetries++;
                emptyResponseRetryNeeded = true;
                break;
              }
              throw new Error(`muse-shim error [${event.code}]: ${event.message}`);
            }
          }
        } catch (err) {
          if (isAbortError(err, signal)) {
            await this.cancelShimBestEffort();
            return {
              stopReason: 'cancelled',
              finalText: '',
              toolRounds,
              repairRetries,
              turnCount,
            };
          }
          throw err;
        }

        if (emptyResponseRetryNeeded) {
          // Muse accepted the previous bubble into its chat history but silently dropped
          // generation; nudge once without re-sending a huge prompt.
          nextMessage = 'Please respond to my previous message above.';
          continue;
        }

        emitProse(streamFilter.flush());

        if (signal?.aborted) {
          await this.cancelShimBestEffort();
          return {
            stopReason: 'cancelled',
            finalText: '',
            toolRounds,
            repairRetries,
            turnCount,
          };
        }

        if (!receivedDone && !this.preambleSent) {
          this.preambleSent = true;
        }

        const parsed = parseHandsCalls(fullMarkdown);
        const voiceMd =
          voiceClips.length > 0 ? formatVoiceClipMarkdown(voiceClips) : '';

        if (parsed.calls.length === 0 && parsed.errors.length === 0) {
          const baseText = parsed.prose || fullMarkdown;
          // Emit full baseText ONLY if no prose was already streamed via turn.delta.
          // When prose WAS streamed via rendered a11y_tree, append any Markdown media embeds
          // (`![...](...)`) or local file links recovered via lossless clipboard_copy.
          if (streamedProseChars === 0 && baseText) {
            emitProse(baseText);
          } else if (baseText) {
            const missingMedia = extractMissingMarkdownMediaAndLinks(
              streamedProseText,
              baseText,
            );
            if (missingMedia) {
              emitProse(`\n\n${missingMedia}`);
            }
          }
          if (voiceMd) {
            emitProse(streamedProseChars > 0 ? `\n\n${voiceMd}` : voiceMd);
          }
          const finalText = voiceMd
            ? baseText
              ? `${baseText}\n\n${voiceMd}`
              : voiceMd
            : baseText;
          return {
            stopReason: 'end_turn',
            finalText,
            toolRounds,
            repairRetries,
            turnCount,
          };
        }

        if (streamedProseChars > 0 && parsed.prose) {
          const missingMidMedia = extractMissingMarkdownMediaAndLinks(
            streamedProseText,
            parsed.prose,
          );
          if (missingMidMedia) {
            emitProse(`\n\n${missingMidMedia}\n\n`);
          }
        }
        if (voiceMd) {
          emitProse(streamedProseChars > 0 ? `\n\n${voiceMd}\n\n` : `${voiceMd}\n\n`);
        }

        if (parsed.calls.length === 0 && parsed.errors.length > 0) {
          if (repairRetries < this.config.maxRepairRetries) {
            repairRetries++;
            nextMessage = formatHandsErrors(parsed.errors);
            continue;
          }
          const failureSummary =
            `Unable to parse <hands_call> after ${this.config.maxRepairRetries} repair retries:\n` +
            parsed.errors.map((e) => `- ${e.id ?? 'unknown'}: ${e.reason}`).join('\n');
          callbacks.onAssistantDelta(`\n\n${failureSummary}`);
          return {
            stopReason: 'end_turn',
            finalText: failureSummary,
            toolRounds,
            repairRetries,
            turnCount,
          };
        }

        if (toolRounds >= this.config.maxToolRounds) {
          const msg = `Stopped after reaching max_tool_rounds (${this.config.maxToolRounds}).`;
          callbacks.onAssistantDelta(`\n\n${msg}`);
          return {
            stopReason: 'max_turn_requests',
            finalText: msg,
            toolRounds,
            repairRetries,
            turnCount,
          };
        }

        if (streamedProseChars === 0 && parsed.prose) {
          emitProse(parsed.prose);
        }

        toolRounds++;
        let results: HandsToolResult[] | null;
        try {
          results = await this.executeBatch(parsed.calls, toolIndex, signal);
        } catch (err) {
          if (isAbortError(err, signal)) {
            await this.cancelShimBestEffort();
            return {
              stopReason: 'cancelled',
              finalText: '',
              toolRounds,
              repairRetries,
              turnCount,
            };
          }
          throw err;
        }

        if (results === null || signal?.aborted) {
          await this.cancelShimBestEffort();
          return {
            stopReason: 'cancelled',
            finalText: '',
            toolRounds,
            repairRetries,
            turnCount,
          };
        }

        const errorSuffix =
          parsed.errors.length > 0 && repairRetries < this.config.maxRepairRetries
            ? `\n\n${formatHandsErrors(parsed.errors)}`
            : '';
        if (errorSuffix) repairRetries++;

        const budget = Math.max(256, this.config.maxPromptCharsInline - errorSuffix.length);
        const formattedResults = budgetFormattedResults(results, budget);
        nextMessage = `${formattedResults}${errorSuffix}`;
      }
    } finally {
      Object.assign(this.callbacks, previousCallbacks);
    }
  }
}
