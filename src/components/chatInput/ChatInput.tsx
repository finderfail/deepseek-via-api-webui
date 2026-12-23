import clsx from 'clsx'
import { memo, useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  IconCheckOutline16,
  IconChevronDownOutline14,
  IconPaperclipOutline16,
  IconSendOutline16,
  IconStopFill16,
} from '../base/icons.js'
import {
  useSettings,
  setEffort,
  setModel,
  isEffortLocked,
  isProxyModel,
  isExternalModel,
  isUniversalModel,
  isZaiModel,
  effortOptionsFor,
  type Effort,
} from '../../services/settings.js'
import type { ChatModel } from '../../services/api/types.js'
import { useIsMobile } from '../../app/viewport.js'
import { sendMessage, stopReply, useChatStore } from '../../services/chat/store.js'
import {
  addDraftFiles,
  EMPTY_DRAFT,
  getDraft,
  prepareDraftMessage,
  removeDraftAttachment,
  retryDraftAttachment,
  setDraftText,
  useDrafts,
} from '../../services/chat/drafts.js'
import { IconButton } from '../base/IconButton.js'
import { useAnchoredPosition, useDismiss } from '../base/anchored.js'
import { ensureApiKey, ensureModelApiKey } from '../settings/settingsDialogState.js'
import { DragMask, useFileDrop } from './DragMask.js'
import { showToast } from '../base/toastState.js'
import { ACCEPT, useUploads } from '../../services/attachments.js'
import { DraftAttachments } from './DraftAttachments.js'
import { useVoiceInput } from './useVoiceInput.js'
import { VoiceButton } from './VoiceButton.js'
import { Spectrum } from './Spectrum.js'
import { useTranslate, type TranslationKey } from '../../i18n/index.js'
import styles from './ChatInput.module.css'

export const ChatInput = memo(function ChatInput({ sessionId }: { sessionId: string | null }) {
  // 切换目标时释放录音、转写和 DOM 状态；文字与附件由草稿服务保留。
  return <Input key={sessionId === null ? 'new' : `session:${sessionId}`} sessionId={sessionId} />
})

const MODEL_GROUPS: {
  provider: TranslationKey
  models: { value: ChatModel; label: TranslationKey }[]
}[] = [
  {
    provider: 'providerUniversal',
    models: [{ value: 'gemma-3-4b-it', label: 'modelGemma' }],
  },
  {
    provider: 'providerDeepSeek',
    models: [
      { value: 'deepseek-flash', label: 'modelFlash' },
      { value: 'deepseek-v4-pro', label: 'modelPro' },
    ],
  },
  {
    provider: 'providerOpenAI',
    models: [
      { value: 'gpt-6-luna', label: 'modelGpt' },
      { value: 'gpt-oss-120b', label: 'modelGptOss' },
      { value: 'claude-haiku-5-5', label: 'modelClaude' },
    ],
  },
  {
    provider: 'providerZai',
    models: [{ value: 'glm-4.7-flash', label: 'modelGlm' }],
  },
]

const EFFORT_LABELS: Record<Effort, TranslationKey> = {
  none: 'effortNone',
  low: 'effortLow',
  medium: 'effortMedium',
  high: 'effortHigh',
  xhigh: 'effortXHigh',
  max: 'effortMax',
}

/** 推理强度滑块：离散档位，拖动或方向键切换 */
const EffortSlider = ({ effort, options }: { effort: Effort; options: Effort[] }) => {
  const t = useTranslate()
  const last = options.length - 1
  const index = Math.max(0, options.indexOf(effort))
  const thumbSize = 24
  const position = (i: number) => `calc(${thumbSize / 2}px + (100% - ${thumbSize}px) * ${i / last})`
  return (
    <div className={styles.effortSlider}>
      <div className={styles.effortSliderHeader}>
        <span className={styles.effortSliderLabel}>{t('effort')}</span>
        <span className={styles.effortSliderValue}>{t(EFFORT_LABELS[effort])}</span>
      </div>
      <div className={styles.effortSliderTrack}>
        {options.map((value, i) =>
          i > 0 && i < last ? (
            <span key={value} className={styles.effortSliderTick} style={{ left: position(i) }} />
          ) : null
        )}
        <input
          type="range"
          className={styles.effortSliderInput}
          min={0}
          max={last}
          step={1}
          value={index}
          aria-label={t('effort')}
          aria-valuetext={t(EFFORT_LABELS[effort])}
          onChange={(event) => {
            const next = options[Number(event.target.value)]
            if (next) {
              setEffort(next)
            }
          }}
        />
      </div>
    </div>
  )
}

const ModelMenu = ({ disabled }: { disabled: boolean }) => {
  const t = useTranslate()
  const model = useSettings((state) => state.model)
  const effort = useSettings((state) => state.effort)
  const hasDeepSeekKey = useSettings((state) => Boolean(state.apiKey))
  const hasOpenAIKey = useSettings((state) => Boolean(state.openaiApiKey))
  const hasUniversalKey = useSettings((state) => Boolean(state.universalApiKey))
  const hasZaiKey = useSettings((state) => Boolean(state.zaiApiKey))
  const locked = isEffortLocked(model)
  const [open, setOpen] = useState(false)
  const { anchorRef, floatingRef, position } = useAnchoredPosition<
    HTMLButtonElement,
    HTMLDivElement
  >(open, { side: 'top', align: 'start', offset: 6 })
  useDismiss(open, [anchorRef, floatingRef], () => setOpen(false))
  const modelLabel = t(
    MODEL_GROUPS.flatMap((group) => group.models).find((option) => option.value === model)?.label ??
      'modelFlash'
  )
  const effortLabel = t(EFFORT_LABELS[effort])
  return (
    <>
      <button
        ref={anchorRef}
        type="button"
        className={clsx(styles.modelButton, open && styles.modelButtonOpen)}
        aria-label={t('model')}
        aria-haspopup="listbox"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => setOpen((value) => !value)}
      >
        <span className={styles.modelButtonName}>{modelLabel}</span>
        <span className={styles.modelButtonEffort}>{effortLabel}</span>
        <span className={styles.modelButtonArrow}>
          <IconChevronDownOutline14 />
        </span>
      </button>
      {open && !disabled
        ? createPortal(
            <div
              ref={floatingRef}
              className={styles.modelMenu}
              style={position ?? undefined}
              role="listbox"
              aria-label={t('model')}
            >
              <div className={styles.modelMenuTitle}>{t('model')}</div>
              {MODEL_GROUPS.map((group, groupIndex) => (
                <div key={group.provider}>
                  {groupIndex > 0 ? <div className={styles.modelMenuDivider} /> : null}
                  <div className={styles.modelMenuTitle}>{t(group.provider)}</div>
                  {group.models.map((option) => {
                    const available = isProxyModel(option.value)
                      ? hasOpenAIKey
                      : isZaiModel(option.value)
                        ? hasZaiKey
                        : isUniversalModel(option.value)
                          ? hasUniversalKey
                          : hasDeepSeekKey
                    return (
                      <div
                        key={option.value}
                        role="option"
                        aria-selected={model === option.value}
                        aria-disabled={!available}
                        className={clsx(
                          styles.modelMenuItem,
                          !available && styles.modelMenuItemDisabled
                        )}
                        onClick={() => {
                          if (!available) {
                            return
                          }
                          setModel(option.value)
                          setOpen(false)
                        }}
                      >
                        <span>{t(option.label)}</span>
                        {model === option.value ? <IconCheckOutline16 /> : null}
                      </div>
                    )
                  })}
                </div>
              ))}
              <div className={styles.modelMenuDivider} />
              {locked ? (
                <>
                  <div className={styles.modelMenuTitle}>{t('effort')}</div>
                  <div className={styles.modelMenuHint}>{t('effortLockedTooltip')}</div>
                  <div role="option" aria-selected="true" className={styles.modelMenuItem}>
                    <span>{t('effortLow')}</span>
                    <IconCheckOutline16 />
                  </div>
                </>
              ) : (
                <EffortSlider effort={effort} options={effortOptionsFor(model)} />
              )}
            </div>,
            document.body
          )
        : null}
    </>
  )
}

const Input = ({ sessionId }: { sessionId: string | null }) => {
  const t = useTranslate()
  const draft = useDrafts((state) => state.drafts.get(sessionId) ?? EMPTY_DRAFT)
  const { text, attachments } = draft
  const setText = (value: string) => setDraftText(sessionId, value)
  const external = useSettings((state) => isExternalModel(state.model))
  const tasks = useUploads((state) => state.tasks)
  const draftReady = prepareDraftMessage(draft, tasks, !external) !== null
  const streaming = useChatStore(
    (state) => sessionId !== null && Object.hasOwn(state.streaming, sessionId)
  )
  const importingHistory = useChatStore((state) => state.importingHistory)
  const isMobile = useIsMobile()
  const fileInputRef = useRef<HTMLInputElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)

  const acceptFiles = (files: File[]) => {
    if (files.length === 0 || useChatStore.getState().importingHistory) {
      return
    }
    const state = useSettings.getState()
    const deepseekKey = state.apiKey ?? ''
    if (!deepseekKey && !isExternalModel(state.model)) {
      ensureApiKey()
      return
    }
    const error = addDraftFiles(
      sessionId,
      files,
      deepseekKey,
      !isExternalModel(state.model) && Boolean(deepseekKey)
    )
    if (error) {
      showToast(error)
    }
  }
  const retryFile = useCallback(
    (id: string) => {
      if (!useChatStore.getState().importingHistory && ensureApiKey()) {
        retryDraftAttachment(sessionId, id, useSettings.getState().apiKey ?? '')
      }
    },
    [sessionId]
  )
  const removeFile = useCallback(
    (id: string) => {
      if (!useChatStore.getState().importingHistory) {
        removeDraftAttachment(sessionId, id)
      }
    },
    [sessionId]
  )
  const dragging = useFileDrop(acceptFiles)

  /** 转写结果插入到光标处，并把光标移到插入内容之后 */
  const voice = useVoiceInput((transcript) => {
    const textarea = textareaRef.current
    const current = getDraft(sessionId).text
    const start = textarea?.selectionStart ?? current.length
    const end = textarea?.selectionEnd ?? current.length
    setText(current.slice(0, start) + transcript + current.slice(end))
    requestAnimationFrame(() => {
      textarea?.focus({ preventScroll: true })
      textarea?.setSelectionRange(start + transcript.length, start + transcript.length)
    })
  })

  // 欢迎页导入后会话 ID 不变，不能依赖卸载取消语音；订阅开始事件也覆盖快速完成的导入。
  const cancelVoice = voice.cancel
  useEffect(
    () =>
      useChatStore.subscribe((state, previous) => {
        if (state.importingHistory && !previous.importingHistory) {
          cancelVoice()
        }
      }),
    [cancelVoice]
  )

  // 移动端录音时用频谱替代输入框内容
  const recording = voice.status === 'recording'

  useEffect(() => {
    if (external) {
      cancelVoice()
    }
  }, [cancelVoice, external])

  // 排队、上传中或上传失败的附件都留在输入框，全部上传成功后才能发送
  const canSend = !importingHistory && !streaming && voice.status === 'idle' && draftReady

  const send = () => {
    if (
      useChatStore.getState().importingHistory ||
      voice.status !== 'idle' ||
      !prepareDraftMessage(getDraft(sessionId), useUploads.getState().tasks, !external)
    ) {
      return
    }
    // 文本与上传完成态由提交动作读取最新快照，不使用上一次渲染的草稿。
    if (!ensureModelApiKey() || !sendMessage(sessionId)) {
      return
    }
    if (isMobile) {
      textareaRef.current?.blur()
    } else {
      textareaRef.current?.focus()
    }
  }

  return (
    <div
      className={clsx(styles.wrapper, sessionId === null ? styles.home : styles.session)}
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          textareaRef.current?.focus({ preventScroll: true })
        }
      }}
    >
      <DraftAttachments items={attachments} onRetry={retryFile} onRemove={removeFile} />
      <div className={styles.textareaWrapper}>
        <textarea
          ref={textareaRef}
          className={clsx(styles.textarea, recording && isMobile && styles.textareaHidden)}
          placeholder={t('chatInputPlaceholderChat')}
          rows={2}
          // 移动端不自动聚焦，避免一打开就弹出键盘
          autoFocus={!isMobile}
          disabled={importingHistory}
          value={text}
          onChange={(event) => setText(event.target.value)}
          onMouseDown={(event) => {
            // 首次点击时手动聚焦，避免 Safari 把整个页面滚到输入框位置。
            if (isMobile && event.button === 0 && document.activeElement !== event.currentTarget) {
              event.preventDefault()
              event.currentTarget.focus({ preventScroll: true })
            }
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault()
              send()
            }
          }}
          onPaste={(event) => {
            const files = Array.from(event.clipboardData.files)
            if (files.length > 0) {
              event.preventDefault()
              acceptFiles(files)
            }
          }}
        />
        {recording && isMobile ? <Spectrum getAnalyser={voice.getAnalyser} /> : null}
        <div className={styles.mirror} aria-hidden>
          {`${text}\n`}
        </div>
      </div>
      <div className={styles.functionRow}>
        <div className={styles.controls}>
          <ModelMenu disabled={importingHistory} />
        </div>
        <div className={styles.right}>
          <VoiceButton
            status={voice.status}
            disabled={!voice.available || external}
            disabledReason={external ? t('voiceInputUnavailableModel') : undefined}
            seconds={voice.seconds}
            onClick={() => {
              if (
                voice.status !== 'idle' ||
                (!useChatStore.getState().importingHistory && ensureApiKey())
              ) {
                void voice.toggle()
              }
            }}
          />
          <IconButton
            size="m"
            tone="primary"
            icon={<IconPaperclipOutline16 />}
            tooltip={t('uploadFile')}
            disabled={importingHistory}
            onClick={() => {
              const state = useSettings.getState()
              if (state.apiKey || isExternalModel(state.model)) {
                fileInputRef.current?.click()
              } else {
                ensureApiKey()
              }
            }}
          />
          <input
            ref={fileInputRef}
            type="file"
            multiple
            hidden
            accept={ACCEPT}
            onChange={(event) => {
              acceptFiles(Array.from(event.target.files ?? []))
              event.target.value = ''
            }}
          />
          {streaming && sessionId ? (
            <button
              type="button"
              className={styles.sendButton}
              aria-label={t('chatInputStopButtonTooltip')}
              onClick={() => {
                stopReply(sessionId)
              }}
            >
              <IconStopFill16 />
            </button>
          ) : (
            <button
              type="button"
              className={clsx(styles.sendButton, !canSend && styles.disabled)}
              aria-label={t('send')}
              aria-disabled={!canSend}
              onClick={send}
            >
              <IconSendOutline16 />
            </button>
          )}
        </div>
      </div>
      {dragging ? <DragMask /> : null}
    </div>
  )
}
