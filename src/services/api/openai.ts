import { ApiError, readErrorResponse, request } from './client.js'
import { readServerSentEvents } from './sse.js'
import type { MessageStreamEvent, MessageUsage, ProxyModel, StopReason } from './types.js'

/** ProxyAPI 的 OpenAI 兼容接口 */
export const PROXYAPI_ORIGIN = 'https://api.proxyapi.ru'
const PROXYAPI_V1 = `${PROXYAPI_ORIGIN}/v1`
/** ProxyAPI 目录里的模型标识 */
const MODEL_IDS: Record<ProxyModel, string> = {
  'gpt-6-luna': 'openai/gpt-6-luna',
  'gpt-oss-120b': 'openai/gpt-oss-120b',
  'claude-haiku-5-5': 'anthropic/claude-haiku-5-5',
}

export type OpenAIContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } }

export type OpenAIMessage = {
  role: 'system' | 'user' | 'assistant'
  content: string | OpenAIContentPart[]
}

export type OpenAIChatRequest = {
  model: ProxyModel
  messages: OpenAIMessage[]
  reasoning_effort?: 'low' | 'medium' | 'high'
}

/** 用 GET /models 校验 ProxyAPI Key（不产生费用） */
export const verifyOpenAIKey = async (apiKey: string, signal?: AbortSignal): Promise<void> => {
  await request(`${PROXYAPI_V1}/models`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${apiKey}` },
    signal,
  })
}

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
 * POST /v1/chat/completions（stream: true），把 OpenAI 流转换成应用内部的事件序列。
 * 流以 [DONE] 或 finish_reason 收尾。
 */
export async function* streamOpenAIMessage(
  apiKey: string,
  body: OpenAIChatRequest,
  signal: AbortSignal
): AsyncGenerator<MessageStreamEvent> {
  const modelId = MODEL_IDS[body.model]
  const response = await request(`${PROXYAPI_V1}/chat/completions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
    },
    body: JSON.stringify({
      model: modelId,
      messages: body.messages,
      ...(body.reasoning_effort ? { reasoning_effort: body.reasoning_effort } : {}),
      stream: true,
      stream_options: { include_usage: true },
    }),
    signal,
  })
  const contentType = response.headers.get('Content-Type') ?? ''
  if (!response.body || !contentType.includes('text/event-stream')) {
    throw await readErrorResponse(response, 'protocol', '')
  }

  yield { type: 'message_start', message: { id: '', model: modelId } }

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
