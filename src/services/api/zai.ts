import { ApiError, readErrorResponse, request } from './client.js'
import { readServerSentEvents } from './sse.js'
import type { OpenAIMessage } from './openai.js'
import type { MessageStreamEvent, MessageUsage, StopReason } from './types.js'

/** Z.AI 的 OpenAI 兼容接口 */
export const ZAI_ORIGIN = 'https://api.z.ai'
const ZAI_V4 = `${ZAI_ORIGIN}/api/paas/v4`
const ZAI_MODEL_ID = 'glm-4.7-flash'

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

type OpenAIMessageDelta = {
  content?: string | null
  reasoning?: string | null
  reasoning_content?: string | null
}

type OpenAIChunk = {
  choices?: {
    delta?: OpenAIMessageDelta
    message?: OpenAIMessageDelta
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

const reasoningOf = (delta: OpenAIMessageDelta): string => {
  if (typeof delta.reasoning_content === 'string') {
    return delta.reasoning_content
  }
  return typeof delta.reasoning === 'string' ? delta.reasoning : ''
}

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

/** GLM 只有开启/关闭思考两档：none 关闭，其余开启 */
const thinkingOf = (effort: string): { type: 'enabled' | 'disabled' } => ({
  type: effort === 'none' ? 'disabled' : 'enabled',
})

/** 用 GET /api/paas/v4/models 校验 Z.AI Key（不产生费用） */
export const verifyZaiKey = async (apiKey: string, signal?: AbortSignal): Promise<void> => {
  await request(`${ZAI_V4}/models`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${apiKey}` },
    signal,
  })
}

/**
 * POST /api/paas/v4/chat/completions（stream: true），把 OpenAI 兼容流转换成应用内部的事件序列。
 * 流以 [DONE] 或 finish_reason 收尾；不依赖 text/event-stream 响应头，
 * 网关忽略 stream 直接返回完整 JSON 时按同样的事件序列输出。
 */
export async function* streamZaiMessage(
  messages: OpenAIMessage[],
  apiKey: string,
  effort: string,
  signal: AbortSignal
): AsyncGenerator<MessageStreamEvent> {
  const response = await request(`${ZAI_V4}/chat/completions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
    },
    body: JSON.stringify({
      model: ZAI_MODEL_ID,
      messages: toChatMessages(messages),
      thinking: thinkingOf(effort),
      stream: true,
      stream_options: { include_usage: true },
    }),
    signal,
  })
  if (!response.body) {
    throw await readErrorResponse(response, 'protocol', '')
  }

  yield { type: 'message_start', message: { id: '', model: ZAI_MODEL_ID } }

  let blockIndex = -1
  let openBlock: 'thinking' | 'text' | null = null
  let nextIndex = 0
  let stopReason: StopReason = 'end_turn'
  let usage: MessageUsage | undefined
  let sawFinish = false
  let sawContent = false

  function* closeBlock(): Generator<MessageStreamEvent> {
    if (openBlock !== null) {
      yield { type: 'content_block_stop', index: blockIndex }
      openBlock = null
    }
  }

  function* openBlockOf(kind: 'thinking' | 'text'): Generator<MessageStreamEvent> {
    if (openBlock === kind) {
      return
    }
    yield* closeBlock()
    blockIndex = nextIndex++
    openBlock = kind
    sawContent = true
    yield {
      type: 'content_block_start',
      index: blockIndex,
      content_block:
        kind === 'thinking'
          ? { type: 'thinking', thinking: '', signature: '' }
          : { type: 'text', text: '' },
    }
  }

  function* applyDelta(delta: OpenAIMessageDelta): Generator<MessageStreamEvent> {
    const reasoning = reasoningOf(delta)
    if (reasoning) {
      yield* openBlockOf('thinking')
      yield {
        type: 'content_block_delta',
        index: blockIndex,
        delta: { type: 'thinking_delta', thinking: reasoning },
      }
    }
    if (typeof delta.content === 'string' && delta.content !== '') {
      yield* openBlockOf('text')
      yield {
        type: 'content_block_delta',
        index: blockIndex,
        delta: { type: 'text_delta', text: delta.content },
      }
    }
  }

  const contentType = response.headers.get('Content-Type') ?? ''
  if (contentType.includes('application/json')) {
    const payload: unknown = await response.json()
    if (isErrorBody(payload)) {
      throw new ApiError('stream', payload.error.message)
    }
    const chunk = isRecord(payload) ? (payload as OpenAIChunk) : {}
    const choice = chunk.choices?.[0]
    if (chunk.usage) {
      usage = toUsage(chunk.usage)
    }
    if (choice) {
      sawFinish = true
      stopReason = stopReasonOf(choice.finish_reason)
      if (choice.message) {
        yield* applyDelta(choice.message)
      }
    }
  } else {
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
      if (choice.delta) {
        yield* applyDelta(choice.delta)
      }
    }
  }

  if (!sawFinish) {
    throw new ApiError('interrupted', sawContent ? '' : { key: 'replyEmptyResponse' })
  }
  if (!sawContent && stopReason !== 'refusal') {
    throw new ApiError('protocol', { key: 'replyEmptyResponse' })
  }
  yield* closeBlock()
  yield {
    type: 'message_delta',
    delta: { stop_reason: stopReason, stop_sequence: null },
    usage,
  }
  yield { type: 'message_stop' }
}

/** 用 Z.AI 的模型给首个用户消息生成简短会话标题（非流式、关闭思考） */
export const generateZaiTitle = async (
  text: string,
  apiKey: string,
  signal?: AbortSignal
): Promise<string> => {
  const response = await request(`${ZAI_V4}/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: ZAI_MODEL_ID,
      messages: [
        {
          role: 'system',
          content:
            'Generate a short chat title for the user message below. Reply with the title only, at most 6 words, in the same language as the message, without quotes or trailing punctuation.',
        },
        { role: 'user', content: text.slice(0, 2000) },
      ],
      thinking: { type: 'disabled' },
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
