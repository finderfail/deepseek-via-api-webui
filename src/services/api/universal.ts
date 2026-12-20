import { ApiError, readErrorResponse, request } from './client.js'
import { readServerSentEvents } from './sse.js'
import type { OpenAIMessage } from './openai.js'
import type { MessageStreamEvent, MessageUsage, StopReason } from './types.js'

/** Universal Kriloud 的 OpenAI 兼容接口（无需密钥） */
export const UNIVERSAL_ORIGIN = 'https://ai.universalkriloud.com'
const UNIVERSAL_V1 = `${UNIVERSAL_ORIGIN}/v1`
const UNIVERSAL_MODEL_ID = 'ibm-granite/granite-4.2-3b'

type ChatContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } }

type ChatMessage = {
  role: 'system' | 'user' | 'assistant'
  content: string | ChatContentPart[]
}

const toChatMessages = (messages: OpenAIMessage[]): ChatMessage[] =>
  messages.map((message) => ({
    role: message.role,
    content:
      typeof message.content === 'string'
        ? message.content
        : message.content.map((part) =>
            part.type === 'input_text'
              ? { type: 'text' as const, text: part.text }
              : { type: 'image_url' as const, image_url: { url: part.image_url } }
          ),
  }))

type OpenAIUsage = {
  prompt_tokens?: number
  completion_tokens?: number
  prompt_tokens_details?: { cached_tokens?: number }
}

type OpenAIChunk = {
  choices?: {
    delta?: {
      content?: string | null
      reasoning?: string | null
      reasoning_content?: string | null
    }
    finish_reason?: string | null
  }[]
  usage?: OpenAIUsage | null
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object'

const isErrorBody = (value: unknown): value is { error: { message: string } } =>
  isRecord(value) && isRecord(value.error) && typeof value.error.message === 'string'

const toUsage = (usage: OpenAIUsage): MessageUsage => ({
  input_tokens: usage.prompt_tokens ?? 0,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: usage.prompt_tokens_details?.cached_tokens ?? 0,
  output_tokens: usage.completion_tokens ?? 0,
})

const stopReasonOf = (reason: string | null | undefined): StopReason => {
  switch (reason) {
    case 'length':
      return 'max_tokens'
    case 'content_filter':
      return 'refusal'
    case 'tool_calls':
    case 'function_call':
      return 'tool_use'
    default:
      return 'end_turn'
  }
}

/**
 * POST /v1/chat/completions（stream: true），把 OpenAI 兼容流转换成应用内部的事件序列。
 * 流以 [DONE] 或 finish_reason 收尾。
 */
export async function* streamUniversalMessage(
  messages: OpenAIMessage[],
  signal: AbortSignal
): AsyncGenerator<MessageStreamEvent> {
  const response = await request(`${UNIVERSAL_V1}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
    },
    body: JSON.stringify({
      model: UNIVERSAL_MODEL_ID,
      messages: toChatMessages(messages),
      stream: true,
      stream_options: { include_usage: true },
    }),
    signal,
  })
  const contentType = response.headers.get('Content-Type') ?? ''
  if (!response.body || !contentType.includes('text/event-stream')) {
    throw await readErrorResponse(response, 'protocol', '')
  }

  yield { type: 'message_start', message: { id: '', model: UNIVERSAL_MODEL_ID } }

  let blockIndex = -1
  let openBlock: 'thinking' | 'text' | null = null
  let nextIndex = 0
  let stopReason: StopReason = 'end_turn'
  let usage: MessageUsage | undefined
  let sawFinish = false

  for await (const { data } of readServerSentEvents(response.body, signal)) {
    if (data === '[DONE]') {
      sawFinish = true
      break
    }
    let payload: unknown
    try {
      payload = JSON.parse(data)
    } catch {
      continue
    }
    if (isErrorBody(payload)) {
      throw new ApiError('stream', payload.error.message)
    }
    const chunk = payload as OpenAIChunk
    if (chunk.usage) {
      usage = toUsage(chunk.usage)
    }
    const choice = chunk.choices?.[0]
    if (!choice) {
      continue
    }
    if (choice.finish_reason) {
      sawFinish = true
      stopReason = stopReasonOf(choice.finish_reason)
    }
    const delta = choice.delta
    if (!delta) {
      continue
    }
    const reasoning =
      typeof delta.reasoning_content === 'string'
        ? delta.reasoning_content
        : typeof delta.reasoning === 'string'
          ? delta.reasoning
          : ''
    if (reasoning) {
      if (openBlock !== 'thinking') {
        if (openBlock) {
          yield { type: 'content_block_stop', index: blockIndex }
        }
        blockIndex = nextIndex++
        openBlock = 'thinking'
        yield {
          type: 'content_block_start',
          index: blockIndex,
          content_block: { type: 'thinking', thinking: '', signature: '' },
        }
      }
      yield {
        type: 'content_block_delta',
        index: blockIndex,
        delta: { type: 'thinking_delta', thinking: reasoning },
      }
    }
    if (typeof delta.content === 'string' && delta.content !== '') {
      if (openBlock !== 'text') {
        if (openBlock) {
          yield { type: 'content_block_stop', index: blockIndex }
        }
        blockIndex = nextIndex++
        openBlock = 'text'
        yield {
          type: 'content_block_start',
          index: blockIndex,
          content_block: { type: 'text', text: '' },
        }
      }
      yield {
        type: 'content_block_delta',
        index: blockIndex,
        delta: { type: 'text_delta', text: delta.content },
      }
    }
  }

  if (!sawFinish) {
    throw new ApiError('interrupted', '')
  }
  if (openBlock !== null) {
    yield { type: 'content_block_stop', index: blockIndex }
  }
  yield {
    type: 'message_delta',
    delta: { stop_reason: stopReason, stop_sequence: null },
    usage,
  }
  yield { type: 'message_stop' }
}

/** 用 Universal Kriloud 的模型给首个用户消息生成简短会话标题（非流式） */
export const generateUniversalTitle = async (
  text: string,
  signal?: AbortSignal
): Promise<string> => {
  const response = await request(`${UNIVERSAL_V1}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: UNIVERSAL_MODEL_ID,
      messages: [
        {
          role: 'system',
          content:
            'Generate a short chat title for the user message below. Reply with the title only, at most 6 words, in the same language as the message, without quotes or trailing punctuation.',
        },
        { role: 'user', content: text.slice(0, 2000) },
      ],
      max_tokens: 64,
    }),
    signal,
  })
  const payload: unknown = await response.json()
  if (!isRecord(payload)) {
    return ''
  }
  const choices = Array.isArray(payload.choices) ? payload.choices : []
  const first = isRecord(choices[0]) ? choices[0] : null
  const message = isRecord(first?.message) ? first.message : null
  const content = typeof message?.content === 'string' ? message.content : ''
  return content
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^["'«»“”]+|["'«»“”]+$/g, '')
    .trim()
    .slice(0, 60)
}
