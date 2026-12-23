import { ApiError, readErrorResponse, request } from './client.js'
import { readServerSentEvents } from './sse.js'
import type {
  MessageStreamEvent,
  MessageUsage,
  ProxyModel,
  StopReason,
  TextCitation,
  WebSearchResult,
} from './types.js'

/** ProxyAPI 的统一接口：Responses 格式支持服务端网页搜索 */
export const PROXYAPI_ORIGIN = 'https://api.proxyapi.ru'
const PROXYAPI_V1 = `${PROXYAPI_ORIGIN}/v1`
/** ProxyAPI 目录里的模型标识 */
const MODEL_IDS: Record<ProxyModel, string> = {
  'gpt-6-luna': 'openai/gpt-6-luna',
  'gpt-oss-120b': 'openai/gpt-oss-120b',
  'claude-haiku-5-5': 'anthropic/claude-haiku-5-5',
  'claude-sonnet-5-6': 'anthropic/claude-sonnet-5-6',
}

export type OpenAIContentPart =
  | { type: 'input_text'; text: string }
  | { type: 'input_image'; image_url: string }

export type OpenAIMessage = {
  role: 'system' | 'user' | 'assistant'
  content: string | OpenAIContentPart[]
}

export type OpenAIChatRequest = {
  model: ProxyModel
  messages: OpenAIMessage[]
  reasoning_effort?: 'none' | 'low' | 'medium' | 'high'
}

/** 用 GET /models 校验 ProxyAPI Key（不产生费用） */
export const verifyOpenAIKey = async (apiKey: string, signal?: AbortSignal): Promise<void> => {
  await request(`${PROXYAPI_V1}/models`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${apiKey}` },
    signal,
  })
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object'

const isErrorBody = (value: unknown): value is { error: { message: string } } =>
  isRecord(value) && isRecord(value.error) && typeof value.error.message === 'string'

const numberField = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined

const toUsage = (usage: unknown): MessageUsage | undefined => {
  if (!isRecord(usage)) {
    return undefined
  }
  const details = isRecord(usage.input_tokens_details)
    ? usage.input_tokens_details
    : isRecord(usage.prompt_tokens_details)
      ? usage.prompt_tokens_details
      : undefined
  return {
    input_tokens: numberField(usage.input_tokens) ?? numberField(usage.prompt_tokens) ?? 0,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: numberField(details?.cached_tokens) ?? 0,
    output_tokens: numberField(usage.output_tokens) ?? numberField(usage.completion_tokens) ?? 0,
  }
}

/** instructions 取系统消息；input 为其余消息，文本与图片保持 Responses 的内容块格式 */
const toOpenAIInput = (messages: OpenAIMessage[]) => {
  const instructions = messages
    .filter((message) => message.role === 'system')
    .map((message) =>
      typeof message.content === 'string'
        ? message.content
        : message.content.map((part) => (part.type === 'input_text' ? part.text : '')).join('')
    )
    .join('\n\n')
  const input = messages
    .filter((message) => message.role !== 'system')
    .map((message) => ({ role: message.role, content: message.content }))
  return { instructions, input }
}

const extractOutputText = (payload: unknown): string => {
  if (!isRecord(payload)) {
    return ''
  }
  if (typeof payload.output_text === 'string' && payload.output_text.trim() !== '') {
    return payload.output_text
  }
  const parts: string[] = []
  const output = Array.isArray(payload.output) ? payload.output : []
  for (const item of output) {
    if (!isRecord(item) || item.type !== 'message' || !Array.isArray(item.content)) {
      continue
    }
    for (const part of item.content) {
      if (isRecord(part) && part.type === 'output_text' && typeof part.text === 'string') {
        parts.push(part.text)
      }
    }
  }
  return parts.join(' ').trim()
}

/** 用 ProxyAPI 模型给首个用户消息生成简短会话标题（非流式、不开启搜索） */
export const generateOpenAITitle = async (
  apiKey: string,
  model: ProxyModel,
  text: string,
  signal?: AbortSignal
): Promise<string> => {
  const response = await request(`${PROXYAPI_V1}/responses`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: MODEL_IDS[model],
      instructions:
        'Generate a short chat title for the user message below. Reply with the title only, at most 6 words, in the same language as the message, without quotes or trailing punctuation.',
      input: text.slice(0, 2000),
      reasoning: { effort: 'low' },
    }),
    signal,
  })
  const payload: unknown = await response.json()
  return extractOutputText(payload)
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^["'«»“”]+|["'«»“”]+$/g, '')
    .trim()
    .slice(0, 60)
}

const citationOf = (annotation: unknown): TextCitation | null => {
  if (!isRecord(annotation) || annotation.type !== 'url_citation') {
    return null
  }
  const { url, title } = annotation
  if (typeof url !== 'string' || url === '') {
    return null
  }
  return {
    type: 'web_search_result_location',
    url,
    title: typeof title === 'string' && title !== '' ? title : null,
    cited_text: '',
    encrypted_index: '',
  }
}

const toSearchResult = (citation: TextCitation): WebSearchResult => ({
  type: 'web_search_result',
  title: citation.title ?? citation.url,
  url: citation.url,
  snippet: '',
  site_icon: null,
  site_name: null,
  encrypted_content: '',
  page_age: null,
})

const WEB_SEARCH_NOTE =
  'A web_search tool is available in this conversation. Use it whenever the user asks about recent events, current information, or anything you are unsure about; never reply that you have no internet access without trying web_search first.'

const searchQueries = (action: Record<string, unknown>) => {
  if (typeof action.query === 'string' && action.query.trim() !== '') {
    return [action.query]
  }
  if (Array.isArray(action.queries)) {
    return action.queries.filter((query): query is string => typeof query === 'string')
  }
  return []
}

/**
 * POST /v1/responses（stream: true），把 Responses 流转换成应用内部的事件序列。
 * 允许服务端网页搜索（tools: web_search）；回答引用的 url_citation 注解转为引用，
 * 并在结尾按搜索调用补发工具结果，供步骤时间线与来源列表展示。
 * 流以 response.completed / response.incomplete 或 [DONE] 收尾。
 */
export async function* streamOpenAIMessage(
  apiKey: string,
  body: OpenAIChatRequest,
  signal: AbortSignal
): AsyncGenerator<MessageStreamEvent> {
  const modelId = MODEL_IDS[body.model]
  const { instructions, input } = toOpenAIInput(body.messages)
  const fullInstructions = instructions ? `${instructions}\n\n${WEB_SEARCH_NOTE}` : WEB_SEARCH_NOTE
  const response = await request(`${PROXYAPI_V1}/responses`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
    },
    body: JSON.stringify({
      model: modelId,
      instructions: fullInstructions,
      input,
      tools: [{ type: 'web_search' }],
      ...(body.reasoning_effort ? { reasoning: { effort: body.reasoning_effort } } : {}),
      stream: true,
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
  let emittedText = false
  const deltasByItem = new Set<string>()
  const citations: TextCitation[] = []
  const citedUrls = new Set<string>()
  const searchCalls: string[] = []
  const emittedSearchCalls = new Set<string>()

  const closeBlock = function* (): Generator<MessageStreamEvent> {
    if (openBlock !== null) {
      yield { type: 'content_block_stop', index: blockIndex }
      openBlock = null
    }
  }

  const openBlockOfKind = function* (kind: 'thinking' | 'text'): Generator<MessageStreamEvent> {
    if (openBlock === kind) {
      return
    }
    yield* closeBlock()
    blockIndex = nextIndex++
    openBlock = kind
    yield {
      type: 'content_block_start',
      index: blockIndex,
      content_block:
        kind === 'thinking'
          ? { type: 'thinking', thinking: '', signature: '' }
          : { type: 'text', text: '' },
    }
  }

  const thinkingDelta = function* (text: string): Generator<MessageStreamEvent> {
    if (text === '') {
      return
    }
    yield* openBlockOfKind('thinking')
    yield {
      type: 'content_block_delta',
      index: blockIndex,
      delta: { type: 'thinking_delta', thinking: text },
    }
  }

  const textDelta = function* (text: string): Generator<MessageStreamEvent> {
    if (text === '') {
      return
    }
    emittedText = true
    yield* openBlockOfKind('text')
    yield {
      type: 'content_block_delta',
      index: blockIndex,
      delta: { type: 'text_delta', text },
    }
  }

  const citationDelta = function* (annotation: unknown): Generator<MessageStreamEvent> {
    const citation = citationOf(annotation)
    if (!citation || citedUrls.has(citation.url)) {
      return
    }
    citedUrls.add(citation.url)
    citations.push(citation)
    yield* openBlockOfKind('text')
    yield {
      type: 'content_block_delta',
      index: blockIndex,
      delta: { type: 'citations_delta', citation },
    }
  }

  const messageItem = function* (item: Record<string, unknown>): Generator<MessageStreamEvent> {
    const itemId = typeof item.id === 'string' ? item.id : ''
    const content = Array.isArray(item.content) ? item.content : []
    for (const part of content) {
      if (!isRecord(part) || part.type !== 'output_text') {
        continue
      }
      const streamed =
        itemId !== ''
          ? deltasByItem.has(itemId) || (deltasByItem.size === 0 && emittedText)
          : emittedText
      if (!streamed && typeof part.text === 'string') {
        yield* textDelta(part.text)
      }
      if (Array.isArray(part.annotations)) {
        for (const annotation of part.annotations) {
          yield* citationDelta(annotation)
        }
      }
    }
  }

  const searchCallItem = function* (item: Record<string, unknown>): Generator<MessageStreamEvent> {
    const action = isRecord(item.action) ? item.action : null
    if (!action || action.type !== 'search') {
      return
    }
    const id = typeof item.id === 'string' && item.id !== '' ? item.id : `ws-${nextIndex}`
    if (emittedSearchCalls.has(id)) {
      return
    }
    emittedSearchCalls.add(id)
    searchCalls.push(id)
    yield* closeBlock()
    blockIndex = nextIndex++
    yield {
      type: 'content_block_start',
      index: blockIndex,
      content_block: {
        type: 'server_tool_use',
        id,
        name: 'deepseek_web_search',
        input: { action: 'search', queries: searchQueries(action) },
        caller: { type: 'direct' },
        kind: 'search',
      },
    }
    yield { type: 'content_block_stop', index: blockIndex }
  }

  const applyResponse = function* (
    responseObject: Record<string, unknown> | null
  ): Generator<MessageStreamEvent> {
    if (!responseObject) {
      return
    }
    usage = toUsage(responseObject.usage) ?? usage
    const incomplete = isRecord(responseObject.incomplete_details)
      ? responseObject.incomplete_details
      : null
    const reason = incomplete?.reason
    stopReason =
      reason === 'max_output_tokens'
        ? 'max_tokens'
        : reason === 'content_filter'
          ? 'refusal'
          : 'end_turn'
    const output = Array.isArray(responseObject.output) ? responseObject.output : []
    for (const item of output) {
      if (!isRecord(item)) {
        continue
      }
      if (item.type === 'web_search_call') {
        // 已经输出正文后再补工具块会把正文挤成步骤前的说明文字，只在尚未输出正文时补发
        if (!emittedText) {
          yield* searchCallItem(item)
        }
      } else if (item.type === 'message') {
        yield* messageItem(item)
      }
    }
  }

  for await (const { event: eventName, data } of readServerSentEvents(response.body, signal)) {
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
    const event = isRecord(payload) ? payload : {}
    const type = typeof event.type === 'string' ? event.type : eventName
    switch (type) {
      case 'response.reasoning_summary_text.delta':
      case 'response.reasoning_text.delta':
      case 'response.reasoning.delta':
        if (typeof event.delta === 'string') {
          yield* thinkingDelta(event.delta)
        }
        break
      case 'response.output_text.delta':
        if (typeof event.delta === 'string') {
          if (typeof event.item_id === 'string' && event.item_id !== '') {
            deltasByItem.add(event.item_id)
          }
          yield* textDelta(event.delta)
        }
        break
      case 'response.output_text.annotation.added':
        yield* citationDelta(event.annotation)
        break
      case 'response.output_item.done': {
        const item = isRecord(event.item) ? event.item : null
        if (item?.type === 'web_search_call') {
          yield* searchCallItem(item)
        } else if (item?.type === 'message') {
          yield* messageItem(item)
        }
        break
      }
      case 'response.completed':
      case 'response.incomplete':
        sawFinish = true
        yield* applyResponse(isRecord(event.response) ? event.response : null)
        break
      case 'response.failed': {
        const failed = isRecord(event.response) ? event.response : null
        const error = isRecord(failed?.error) ? failed.error : null
        throw new ApiError(
          'stream',
          typeof error?.message === 'string' ? error.message : 'Response failed'
        )
      }
      case 'error':
        throw new ApiError(
          'stream',
          isRecord(event.error) && typeof event.error.message === 'string'
            ? event.error.message
            : data
        )
      default:
        break
    }
  }

  if (!sawFinish) {
    throw new ApiError('interrupted', '')
  }
  yield* closeBlock()
  if (searchCalls.length > 0) {
    const results = citations.map(toSearchResult)
    for (const id of searchCalls) {
      blockIndex = nextIndex++
      yield {
        type: 'content_block_start',
        index: blockIndex,
        content_block: {
          type: 'web_search_tool_result',
          tool_use_id: id,
          content: results,
          kind: 'search',
        },
      }
      yield { type: 'content_block_stop', index: blockIndex }
    }
  }
  yield {
    type: 'message_delta',
    delta: { stop_reason: stopReason, stop_sequence: null },
    usage,
  }
  yield { type: 'message_stop' }
}
