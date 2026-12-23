import { create } from 'zustand'
import type { ChatModel, ProxyModel, UniversalModel, ZaiModel } from './api/types.js'
import { normalizeLocation, type UserLocation } from './location.js'

export type Locale = 'zh-CN' | 'en-US'

/** 主题偏好；默认跟随系统 */
export type ThemePreference = 'light' | 'dark' | 'system'

export type Effort = 'none' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'

/** 助手人格：默认 Strong Default 提示词，或角色扮演 Claude Fable 5.2 */
export type Persona = 'default' | 'fable'

/** 本机设置，存 localStorage：API Key、语言、主题、位置、模型、人格、推理强度、深度思考与智能搜索开关、侧边栏收起状态 */
type Settings = {
  apiKey: string | null
  openaiApiKey: string | null
  universalApiKey: string | null
  zaiApiKey: string | null
  locale: Locale
  themePreference: ThemePreference
  location: UserLocation | null
  model: ChatModel
  persona: Persona
  effort: Effort
  thinking: boolean
  search: boolean
  siderCollapsed: boolean
}

const KEYS = {
  apiKey: 'chat-demo:api-key',
  openaiApiKey: 'chat-demo:openai-api-key',
  universalApiKey: 'chat-demo:universal-api-key',
  zaiApiKey: 'chat-demo:zai-api-key',
  locale: 'chat-demo:locale',
  location: 'chat-demo:location',
  themePreference: 'chat-demo:theme-preference',
  model: 'chat-demo:model',
  persona: 'chat-demo:persona',
  effort: 'chat-demo:effort',
  thinking: 'chat-demo:thinking',
  search: 'chat-demo:search',
  siderCollapsed: 'chat-demo:sider-collapsed',
} as const

const read = (key: string) => {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

const write = (key: string, value: string | null) => {
  try {
    if (value === null) {
      localStorage.removeItem(key)
    } else {
      localStorage.setItem(key, value)
    }
  } catch {
    // 存储不可用时只在内存中生效
  }
}

/** 位置选择模式跟随浏览器语言，与应用内选择的界面语言无关。 */
export const isChineseBrowser = (): boolean =>
  (typeof navigator === 'undefined' ? 'zh' : navigator.language).toLowerCase().startsWith('zh')

const initialLocale = (): Locale => {
  const saved = read(KEYS.locale)
  if (saved === 'zh-CN' || saved === 'en-US') {
    return saved
  }
  return isChineseBrowser() ? 'zh-CN' : 'en-US'
}

const initialLocation = (): UserLocation | null => {
  try {
    const location = normalizeLocation(JSON.parse(read(KEYS.location) ?? 'null'))
    if (!location) {
      return null
    }
    return isChineseBrowser()
      ? location.region === 'CN' && location.province
        ? location
        : null
      : { region: location.region }
  } catch {
    return null
  }
}

/** 未保存过时跟随系统 */
const initialThemePreference = (): ThemePreference => {
  const saved = read(KEYS.themePreference)
  return saved === 'light' || saved === 'dark' ? saved : 'system'
}

const isChatModel = (value: string | null): value is ChatModel =>
  value === 'deepseek-flash' ||
  value === 'deepseek-v4-pro' ||
  value === 'gpt-6-luna' ||
  value === 'gpt-oss-120b' ||
  value === 'claude-haiku-5-5' ||
  value === 'gemma-3-4b-it' ||
  value === 'glm-4.7-flash'

const isEffort = (value: string | null): value is Effort =>
  value === 'none' ||
  value === 'low' ||
  value === 'medium' ||
  value === 'high' ||
  value === 'xhigh' ||
  value === 'max'

/** 旧版 medium / xhigh / ultra / minimal / none 按服务端别名归到当前档位 */
const legacyEffort = (value: string | null): Effort | null => {
  if (value === 'medium' || value === 'xhigh') {
    return value
  }
  if (value === 'ultra') {
    return 'max'
  }
  return value === 'minimal' || value === 'none' ? 'low' : null
}

/** 未保存过时使用默认模型 deepseek-flash */
const initialModel = (): ChatModel => {
  const saved = read(KEYS.model)
  return isChatModel(saved) ? saved : 'deepseek-flash'
}

/** ProxyAPI 模型（OpenAI 与 Claude）用 ProxyAPI 的 Key */
export const isProxyModel = (model: ChatModel): model is ProxyModel =>
  model === 'gpt-6-luna' || model === 'gpt-oss-120b' || model === 'claude-haiku-5-5'

/** Z.AI 模型用单独的 API Key */
export const isZaiModel = (model: ChatModel): model is ZaiModel => model === 'glm-4.7-flash'

/** 非 DeepSeek 模型：走 OpenAI 兼容接口，附件不上传到 DeepSeek、不支持服务端工具与 latest_reminder */
export const isExternalModel = (
  model: ChatModel
): model is ProxyModel | UniversalModel | ZaiModel =>
  isProxyModel(model) || isZaiModel(model) || model === 'gemma-3-4b-it'

/** Universal Kriloud 模型：用单独的 API Key */
export const isUniversalModel = (model: ChatModel): model is UniversalModel =>
  model === 'gemma-3-4b-it'

const EFFORT_OPTIONS: Record<ChatModel, Effort[]> = {
  'deepseek-flash': ['low', 'high', 'max'],
  'deepseek-v4-pro': ['low'],
  'gpt-6-luna': ['none', 'low', 'medium'],
  'gpt-oss-120b': ['low', 'medium'],
  'claude-haiku-5-5': ['low'],
  'gemma-3-4b-it': ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
  'glm-4.7-flash': ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
}

export const effortOptionsFor = (model: ChatModel): Effort[] => EFFORT_OPTIONS[model]

/** pro 与 claude-haiku-5-5 只配低推理强度 */
export const isEffortLocked = (model: ChatModel): boolean => EFFORT_OPTIONS[model].length === 1

const initialEffort = (model: ChatModel): Effort => {
  const options = effortOptionsFor(model)
  const saved = read(KEYS.effort)
  if (isEffort(saved) && options.includes(saved)) {
    return saved
  }
  const legacy = legacyEffort(saved)
  return legacy && options.includes(legacy) ? legacy : 'low'
}

const model = initialModel()

/** 未保存过时使用默认人格 */
const initialPersona = (): Persona => (read(KEYS.persona) === 'fable' ? 'fable' : 'default')

export const useSettings = create<Settings>(() => ({
  apiKey: read(KEYS.apiKey),
  openaiApiKey: read(KEYS.openaiApiKey),
  universalApiKey: read(KEYS.universalApiKey),
  zaiApiKey: read(KEYS.zaiApiKey),
  locale: initialLocale(),
  location: initialLocation(),
  themePreference: initialThemePreference(),
  model,
  persona: initialPersona(),
  effort: initialEffort(model),
  thinking: read(KEYS.thinking) === 'true',
  search: read(KEYS.search) === 'true',
  siderCollapsed: read(KEYS.siderCollapsed) === 'true',
}))

export const setLocale = (locale: Locale) => {
  write(KEYS.locale, locale)
  useSettings.setState({ locale })
}

export const setLocation = (value: UserLocation | null) => {
  const location = normalizeLocation(value)
  write(KEYS.location, location ? JSON.stringify(location) : null)
  useSettings.setState({ location })
}

export const setThemePreference = (themePreference: ThemePreference) => {
  write(KEYS.themePreference, themePreference)
  useSettings.setState({ themePreference })
}

export const setApiKey = (apiKey: string | null) => {
  write(KEYS.apiKey, apiKey)
  useSettings.setState({ apiKey })
}

export const setOpenaiApiKey = (openaiApiKey: string | null) => {
  write(KEYS.openaiApiKey, openaiApiKey)
  useSettings.setState({ openaiApiKey })
}

export const setUniversalApiKey = (universalApiKey: string | null) => {
  write(KEYS.universalApiKey, universalApiKey)
  useSettings.setState({ universalApiKey })
}

export const setZaiApiKey = (zaiApiKey: string | null) => {
  write(KEYS.zaiApiKey, zaiApiKey)
  useSettings.setState({ zaiApiKey })
}

/** 切模型时若当前推理强度不适用则降到低 */
export const setModel = (model: ChatModel) => {
  write(KEYS.model, model)
  const { effort } = useSettings.getState()
  if (!effortOptionsFor(model).includes(effort)) {
    write(KEYS.effort, 'low')
    useSettings.setState({ model, effort: 'low' })
  } else {
    useSettings.setState({ model })
  }
}

export const setPersona = (persona: Persona) => {
  write(KEYS.persona, persona)
  useSettings.setState({ persona })
}

/** pro 与 claude-haiku-5-5 固定低推理强度，不允许改动 */
export const setEffort = (effort: Effort) => {
  const { model } = useSettings.getState()
  if (isEffortLocked(model) || !effortOptionsFor(model).includes(effort)) {
    return
  }
  write(KEYS.effort, effort)
  useSettings.setState({ effort })
}

export const setThinking = (thinking: boolean) => {
  write(KEYS.thinking, String(thinking))
  useSettings.setState({ thinking })
}

export const setSearch = (search: boolean) => {
  write(KEYS.search, String(search))
  useSettings.setState({ search })
}

export const setSiderCollapsed = (siderCollapsed: boolean) => {
  write(KEYS.siderCollapsed, String(siderCollapsed))
  useSettings.setState({ siderCollapsed })
}
