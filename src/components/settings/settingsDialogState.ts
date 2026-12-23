import { create } from 'zustand'
import { isProxyModel, isUniversalModel, isZaiModel, useSettings } from '../../services/settings.js'

/** 设置弹窗的分组：通用设置 / 数据管理 */
export type SettingsSection = 'general' | 'data'

/** 设置弹窗：侧边栏底部、没有 API Key 时的操作与 401 提示都可以打开；section 为打开时选中的分组 */
export const useSettingsDialog = create(() => ({
  open: false,
  section: 'general' as SettingsSection,
}))

export const openSettings = (section: SettingsSection) =>
  useSettingsDialog.setState({ open: true, section })

export const closeSettings = () => useSettingsDialog.setState({ open: false })

/** 没有 API Key 时打开设置并选中 API Key 所在的「数据管理」，返回是否已有 Key */
export const ensureApiKey = () => {
  if (useSettings.getState().apiKey) {
    return true
  }
  openSettings('data')
  return false
}

/** 当前模型对应的 API Key：ProxyAPI 模型用 ProxyAPI 的 Key，Z.AI 模型用 Z.AI 的 Key，Universal 模型用 Universal 的 Key，其余用 DeepSeek 的 Key */
export const ensureModelApiKey = () => {
  const { model, apiKey, openaiApiKey, universalApiKey, zaiApiKey } = useSettings.getState()
  const ready = isProxyModel(model)
    ? Boolean(openaiApiKey)
    : isZaiModel(model)
      ? Boolean(zaiApiKey)
      : isUniversalModel(model)
        ? Boolean(universalApiKey)
        : Boolean(apiKey)
  if (ready) {
    return true
  }
  openSettings('data')
  return false
}
