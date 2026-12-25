import crypto from 'node:crypto';
import { parseHandsCalls } from '@muse-hands/shared';

export interface OpenAiTextContentPart {
  type: 'text';
  text: string;
}

export interface OpenAiGenericContentPart {
  type: string;
  text?: string;
  [key: string]: unknown;
}

export type OpenAiContentPart = OpenAiTextContentPart | OpenAiGenericContentPart;

export interface OpenAiToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

export interface OpenAiMessage {
  role: 'system' | 'user' | 'assistant' | 'tool' | 'developer';
  content: string | OpenAiContentPart[] | null;
  name?: string;
  tool_calls?: OpenAiToolCall[];
  tool_call_id?: string;
}

export interface OpenAiFunctionDefinition {
  name: string;
  description?: string;
  parameters?: Record<string, unknown>;
}

export interface OpenAiToolDefinition {
  type: 'function';
  function: OpenAiFunctionDefinition;
}

export interface OpenAiChatCompletionRequest {
  model?: string;
  messages: OpenAiMessage[];
  tools?: OpenAiToolDefinition[];
  tool_choice?: 'none' | 'auto' | 'required' | { type: 'function'; function: { name: string } };
  stream?: boolean;
  temperature?: number;
  max_tokens?: number;
  user?: string;
  session_id?: string;
}

export interface OpenAiAssistantMessage {
  role: 'assistant';
  content: string | null;
  tool_calls?: OpenAiToolCall[];
}

export interface OpenAiUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
}

export interface OpenAiChatCompletionResponse {
  id: string;
  object: 'chat.completion';
  created: number;
  model: string;
  choices: Array<{
    index: number;
    message: OpenAiAssistantMessage;
    finish_reason: 'stop' | 'tool_calls';
  }>;
  usage: OpenAiUsage;
}

export interface OpenAiToolCallDelta {
  index: number;
  id?: string;
  type?: 'function';
  function?: {
    name?: string;
    arguments?: string;
  };
}

export interface OpenAiChatCompletionChunk {
  id: string;
  object: 'chat.completion.chunk';
  created: number;
  model: string;
  choices: Array<{
    index: number;
    delta: {
      role?: 'assistant';
      content?: string | null;
      tool_calls?: OpenAiToolCallDelta[];
    };
    finish_reason: 'stop' | 'tool_calls' | null;
  }>;
}

export interface ParsedMuseOpenAiReply {
  content: string | null;
  toolCalls: OpenAiToolCall[];
  finishReason: 'stop' | 'tool_calls';
}

export function flattenMessageContent(content: OpenAiMessage['content']): string {
  if (content === null || content === undefined) return '';
  if (typeof content === 'string') return content;
  const parts: string[] = [];
  for (const part of content) {
    if (typeof part?.text === 'string') {
      parts.push(part.text);
    } else if (part?.type) {
      parts.push(`[${part.type} part]`);
    }
  }
  return parts.join('\n');
}

function buildToolInstructions(
  tools: OpenAiToolDefinition[],
  toolChoice: OpenAiChatCompletionRequest['tool_choice'],
): string {
  const catalog = tools
    .filter((t) => t.type === 'function' && t.function?.name)
    .map((t) => ({
      name: t.function.name,
      description: t.function.description ?? '',
      parameters: t.function.parameters ?? { type: 'object', properties: {} },
    }));

  const choiceLines: string[] = [];
  if (toolChoice === 'required') {
    choiceLines.push('You MUST call at least one tool from the list below in your response.');
  } else if (
    toolChoice &&
    typeof toolChoice === 'object' &&
    toolChoice.type === 'function' &&
    toolChoice.function?.name
  ) {
    choiceLines.push(
      `You MUST call the tool "${toolChoice.function.name}" using a <hands_call> block.`,
    );
  }

  return [
    '[TOOL CALLING PROTOCOL]',
    'When you want to call a tool, emit one or more XML-framed JSON blocks in this exact format and then stop immediately:',
    '<hands_call id="call_1">',
    '{"tool": "<tool_name>", "args": { ... }}',
    '</hands_call>',
    'Do not simulate tool results. Wait for <hands_result> in the next turn.',
    'If no tool call is needed, answer normally in plain text/Markdown.',
    ...choiceLines,
    'Available tools (JSON):',
    JSON.stringify(catalog),
    '[/TOOL CALLING PROTOCOL]',
  ].join('\n');
}

/**
 * Translates an OpenAI `ChatCompletionRequest` (messages + optional `tools[]`)
 * into a single structured prompt suitable for `muse-shim`, embedding
 * `<hands_call>` instructions whenever tools are active.
 */
export function buildMusePrompt(request: OpenAiChatCompletionRequest): string {
  const sections: string[] = [];
  const systemParts: string[] = [];
  const conversationParts: string[] = [];

  for (const msg of request.messages) {
    const text = flattenMessageContent(msg.content);
    if (msg.role === 'system' || msg.role === 'developer') {
      if (text.trim()) systemParts.push(text.trim());
      continue;
    }

    if (msg.role === 'user') {
      const label = msg.name ? `USER (${msg.name})` : 'USER';
      conversationParts.push(`${label}:\n${text}`);
      continue;
    }

    if (msg.role === 'assistant') {
      const bits: string[] = [];
      if (text.trim()) bits.push(text);
      if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
        for (const tc of msg.tool_calls) {
          let parsedArgs: unknown = {};
          try {
            parsedArgs = tc.function.arguments ? JSON.parse(tc.function.arguments) : {};
          } catch {
            parsedArgs = { _raw: tc.function.arguments };
          }
          bits.push(
            `<hands_call id="${tc.id}">\n${JSON.stringify({
              tool: tc.function.name,
              args: parsedArgs,
            })}\n</hands_call>`,
          );
        }
      }
      conversationParts.push(`ASSISTANT:\n${bits.join('\n')}`);
      continue;
    }

    if (msg.role === 'tool') {
      const id = msg.tool_call_id ?? 'call';
      const toolAttr = msg.name ? ` tool="${msg.name}"` : '';
      conversationParts.push(
        `<hands_result id="${id}"${toolAttr} status="ok">\n${text}\n</hands_result>`,
      );
    }
  }

  if (systemParts.length > 0) {
    sections.push(`[SYSTEM]\n${systemParts.join('\n\n')}\n[/SYSTEM]`);
  }

  const toolsActive =
    Array.isArray(request.tools) &&
    request.tools.length > 0 &&
    request.tool_choice !== 'none';

  if (toolsActive && request.tools) {
    sections.push(buildToolInstructions(request.tools, request.tool_choice));
  }

  if (conversationParts.length > 0) {
    sections.push(conversationParts.join('\n\n'));
  }

  return sections.join('\n\n').trim();
}

/**
 * Parses a Muse Markdown reply into OpenAI assistant message fields
 * (`content`, `tool_calls`, and `finish_reason`) using `parseHandsCalls`.
 */
export function parseMuseReplyToOpenAi(
  markdown: string,
  idPrefix?: string,
): ParsedMuseOpenAiReply {
  const parsed = parseHandsCalls(markdown);

  if (parsed.calls.length > 0) {
    const prefix = idPrefix ?? `call_${crypto.randomBytes(4).toString('hex')}`;
    const toolCalls: OpenAiToolCall[] = parsed.calls.map((call, index) => ({
      id: call.id || `${prefix}_${index + 1}`,
      type: 'function',
      function: {
        name: call.tool,
        arguments: JSON.stringify(call.args),
      },
    }));

    return {
      content: parsed.prose.length > 0 ? parsed.prose : null,
      toolCalls,
      finishReason: 'tool_calls',
    };
  }

  // If no valid calls were extracted and there were malformed tags, keep the raw reply
  // verbatim so nothing is silently discarded.
  const content =
    parsed.errors.length > 0 ? markdown : parsed.prose.length > 0 ? parsed.prose : markdown;

  return {
    content,
    toolCalls: [],
    finishReason: 'stop',
  };
}

export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.max(1, Math.ceil(text.length / 4));
}

export function buildChatCompletionResponse(params: {
  id: string;
  created: number;
  model: string;
  prompt: string;
  rawReply: string;
  parsed: ParsedMuseOpenAiReply;
}): OpenAiChatCompletionResponse {
  const promptTokens = estimateTokens(params.prompt);
  const completionTokens = estimateTokens(params.rawReply);
  const message: OpenAiAssistantMessage = {
    role: 'assistant',
    content: params.parsed.content,
    ...(params.parsed.toolCalls.length > 0 ? { tool_calls: params.parsed.toolCalls } : {}),
  };

  return {
    id: params.id,
    object: 'chat.completion',
    created: params.created,
    model: params.model,
    choices: [
      {
        index: 0,
        message,
        finish_reason: params.parsed.finishReason,
      },
    ],
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
    },
  };
}

export function buildStreamChunk(params: {
  id: string;
  created: number;
  model: string;
  delta: OpenAiChatCompletionChunk['choices'][number]['delta'];
  finishReason: 'stop' | 'tool_calls' | null;
}): OpenAiChatCompletionChunk {
  return {
    id: params.id,
    object: 'chat.completion.chunk',
    created: params.created,
    model: params.model,
    choices: [
      {
        index: 0,
        delta: params.delta,
        finish_reason: params.finishReason,
      },
    ],
  };
}
