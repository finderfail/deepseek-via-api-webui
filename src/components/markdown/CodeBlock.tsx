import { useTranslate } from '../../i18n/index.js'
import { memo, useEffect, useMemo, useReducer, useState } from 'react'
import Prism from 'prismjs'
import {
  getHighlightLang,
  isHighlightLoaded,
  loadHighlight,
} from '../../services/markdown/highlight.js'
import { IconCheckOutline16, IconCopyOutline16 } from '../base/icons.js'
import { showToast } from '../base/toastState.js'
import { copyText } from '../../utils/clipboard.js'
import { MermaidDiagram } from './MermaidDiagram.js'
import styles from './CodeBlock.module.css'

/** 代码块标题栏左侧的双视图切换：labels 对应 [第一个视图, 第二个视图] */
export type CodeViewToggle = {
  labels: [string, string]
  showFirst: boolean
  onToggle: () => void
  ariaLabel: string
}

/** 代码块标题栏：左侧语言名或视图切换，右侧复制 */
const CodeInfoRow = ({
  code,
  infostring,
  toggle,
}: {
  code: string
  infostring: string
  toggle?: CodeViewToggle
}) => {
  const t = useTranslate()
  const [copied, setCopied] = useState(false)
  return (
    <div className={styles.container}>
      {toggle ? (
        <div className="md-code-block-switch" aria-label={toggle.ariaLabel}>
          <button
            type="button"
            className={styles.button}
            aria-pressed={toggle.showFirst}
            onClick={() => !toggle.showFirst && toggle.onToggle()}
          >
            {toggle.labels[0]}
          </button>
          <button
            type="button"
            className={styles.button}
            aria-pressed={!toggle.showFirst}
            onClick={() => toggle.showFirst && toggle.onToggle()}
          >
            {toggle.labels[1]}
          </button>
        </div>
      ) : (
        <span className={styles.name}>{infostring}</span>
      )}
      <button
        type="button"
        className={styles.button}
        onClick={async () => {
          if (!(await copyText(code))) {
            showToast({ key: 'copyFailed' })
            return
          }
          setCopied(true)
          setTimeout(() => setCopied(false), 1500)
        }}
      >
        {copied ? <IconCheckOutline16 /> : <IconCopyOutline16 />}
        <span>{t(copied ? 'copied' : 'copy')}</span>
      </button>
    </div>
  )
}

/** 在沙箱 iframe 中预览模型生成的 HTML：脚本可运行，但不能访问父页面和源站数据 */
const HtmlPreview = ({ code }: { code: string }) => (
  <iframe className={styles.preview} sandbox="allow-scripts" title="HTML preview" srcDoc={code} />
)

/** 代码块：语言包按需加载，不支持或尚未加载的语言按纯文本显示；mermaid 与 html 可在渲染视图和代码之间切换 */
export const CodeBlock = memo(function CodeBlock({
  code,
  infostring,
  loading = false,
}: {
  code: string
  infostring: string
  loading?: boolean
}) {
  const t = useTranslate()
  const lower = infostring.toLowerCase()
  const isMermaid = lower === 'mermaid'
  const isHtml = lower === 'html' || lower === 'htm'
  const [showDiagram, setShowDiagram] = useState(true)
  const [showPreview, setShowPreview] = useState(false)
  // 语言包注册在全局 Prism 上，每次渲染直接判断；加载完成后触发一次重渲染
  const rerender = useReducer((n: number) => n + 1, 0)[1]
  const lang = getHighlightLang(infostring)
  const loaded = lang !== null && isHighlightLoaded(lang)
  useEffect(() => {
    if (lang === null || loaded) {
      return
    }
    let unmounted = false
    loadHighlight(lang).then(() => {
      if (!unmounted) {
        rerender()
      }
    })
    return () => {
      unmounted = true
    }
  }, [lang, loaded, rerender])
  const renderedHtml = useMemo(() => {
    const name = lang !== null && loaded ? lang : 'plaintext'
    return Prism.highlight(code, Prism.languages[name], name)
  }, [code, lang, loaded])
  const toggle: CodeViewToggle | undefined = isMermaid
    ? {
        labels: [t('mermaidDiagram'), t('mermaidCode')],
        showFirst: showDiagram,
        onToggle: () => setShowDiagram((show) => !show),
        ariaLabel: t('mermaidSwitchLabel'),
      }
    : isHtml
      ? {
          labels: [t('htmlPreview'), t('mermaidCode')],
          showFirst: showPreview,
          onToggle: () => setShowPreview((show) => !show),
          ariaLabel: t('htmlPreviewSwitchLabel'),
        }
      : undefined
  return (
    <div className="md-code-block">
      <div className="md-code-block-banner">
        <CodeInfoRow code={code} infostring={infostring} toggle={toggle} />
      </div>
      {isMermaid && showDiagram ? (
        <MermaidDiagram code={code} loading={loading} />
      ) : isHtml && showPreview ? (
        <HtmlPreview code={code} />
      ) : (
        <pre dangerouslySetInnerHTML={{ __html: renderedHtml }}></pre>
      )}
    </div>
  )
})
