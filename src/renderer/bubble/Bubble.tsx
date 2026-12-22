import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { BubbleNotice, Phase, RealtimeState } from '@shared/types'
import type { BubbleUpdate } from '@shared/ipc'

interface State {
  phase: Phase
  note: string
  user: string
  userFinal: boolean
  assistant: string
  streaming: boolean
  notice: BubbleNotice | null
  pinned: boolean
  side: 'left' | 'right'
  name: string
  hotkey: string
  animKey: number
  step: { text: string; done: boolean; ok: boolean } | null
  approve: { id: string; title: string; detail: string } | null
  reasoning: string
  reasoningOpen: boolean
}

const initial: State = {
  phase: 'idle',
  note: '',
  user: '',
  userFinal: false,
  assistant: '',
  streaming: false,
  notice: null,
  pinned: false,
  side: 'right',
  name: '小伴',
  hotkey: '开麦键',
  animKey: 0,
  step: null,
  approve: null,
  reasoning: '',
  reasoningOpen: false
}

function reduce(state: State, u: BubbleUpdate): State {
  switch (u.type) {
    case 'phase':
      return {
        ...state,
        phase: u.phase,
        note: u.note ?? '',
        notice: u.phase === 'listening' ? null : state.notice,
        animKey: u.phase === 'listening' ? state.animKey + 1 : state.animKey
      }
    case 'user':
      return { ...state, user: u.text, userFinal: u.final }
    case 'assistant-reset':
      return { ...state, assistant: '', streaming: true, step: null, approve: null }
    case 'assistant-delta':
      return { ...state, assistant: state.assistant + u.text, streaming: true }
    case 'assistant-end':
      return { ...state, streaming: false }
    case 'notice':
      return { ...state, notice: u.notice }
    case 'pin':
      return { ...state, pinned: u.pinned }
    case 'anchor':
      return { ...state, side: u.side }
    case 'reasoning-reset':
      return { ...state, reasoning: '', reasoningOpen: false }
    case 'reasoning-delta':
      return { ...state, reasoning: state.reasoning + u.text }
    case 'agent-step':
      return { ...state, step: { text: `${u.text}`, done: u.done, ok: u.ok === true } }
    case 'approve':
      return { ...state, approve: u.req }
    case 'meta':
      return { ...state, name: u.assistantName, hotkey: u.hotkey || state.hotkey }
    default:
      return state
  }
}

const clean = (text: string): string =>
  text
    .replace(/```[\s\S]*?```/g, '［代码］')
    .replace(/\*\*(.*?)\*\*/g, '$1')
    .replace(/__(.*?)__/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/`([^`]*)`/g, '$1')

export default function Bubble(): React.ReactElement {
  const [state, setState] = useState<State>(initial)
  const [rtState, setRtState] = useState<RealtimeState>('off')
  const [draft, setDraft] = useState('')
  const [copyFeedback, setCopyFeedback] = useState('')
  const cardRef = useRef<HTMLDivElement | null>(null)
  const bodyRef = useRef<HTMLDivElement | null>(null)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const measureRef = useRef<(() => void) | null>(null)
  const lastSize = useRef<{ w: number; h: number } | null>(null)
  const copyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  useEffect(() => () => clearTimeout(copyTimer.current), [])

  useEffect(() => {
    void window.bwu.realtime.getState().then(setRtState)
    return window.bwu.realtime.onState(setRtState)
  }, [])

  const report = useCallback((): void => {
    const el = cardRef.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    if (rect.width < 120 || rect.height < 40) return
    const w = Math.ceil(rect.width)
    const h = Math.ceil(rect.height)
    if (lastSize.current && lastSize.current.w === w && lastSize.current.h === h) return
    lastSize.current = { w, h }
    window.bwu.bubble.resize(w, h)
  }, [])

  useEffect(() => {
    const offUpdate = window.bwu.bubble.onUpdate((u) => setState((s) => reduce(s, u)))
    const offMeasure = window.bwu.bubble.onMeasure(() => {
      report()
      window.setTimeout(report, 120)
    })
    measureRef.current = report
    return () => {
      offUpdate()
      offMeasure()
    }
  }, [report])

  // 内容自适应窗口尺寸
  useLayoutEffect(() => {
    report()
    const ro = new ResizeObserver(report)
    if (cardRef.current) ro.observe(cardRef.current)
    // 窗口隐藏时 Chromium 会报 0 尺寸，这里用低频轮询兜底，确保尺寸最终收敛
    const timer = window.setInterval(() => {
      if (!document.hidden) report()
    }, 500)
    document.addEventListener('visibilitychange', report)
    return () => {
      ro.disconnect()
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', report)
    }
  }, [report])

  // 每次开始新的对话时让气泡"弹"一下
  useEffect(() => {
    const el = cardRef.current
    if (!el) return
    el.classList.remove('is-pop')
    void el.offsetWidth
    el.classList.add('is-pop')
  }, [state.animKey])

  // 自动滚到底部
  useEffect(() => {
    const el = bodyRef.current
    const selection = window.getSelection()
    if (el && !(selection && !selection.isCollapsed && el.contains(selection.anchorNode))) el.scrollTop = el.scrollHeight
  }, [state.assistant, state.user, state.notice, state.reasoning])

  // 确认卡出现时把它滚进视野（不然会被"自动滚到底"顶出去）
  useEffect(() => {
    if (!state.approve) return
    const el = bodyRef.current?.querySelector('.approve')
    if (el) el.scrollIntoView({ block: 'nearest' })
  }, [state.approve])

  // 点击输入框：窗口平时 focusable:false 不抢焦点，这里临时申请焦点再聚焦输入框
  const grabFocus = useCallback((): void => {
    window.bwu.bubble.requestFocus()
    window.setTimeout(() => inputRef.current?.focus(), 60)
  }, [])

  const submit = useCallback((): void => {
    const text = draft.trim()
    if (!text) return
    setDraft('')
    window.bwu.bubble.submit(text)
    window.setTimeout(() => inputRef.current?.focus(), 60)
  }, [draft])

  const stateText = useMemo(() => {
    // 状态前的图标：闲聊/思考用 💬，真正在动工具用 💻
    const icon = state.phase === 'acting' ? '💻 ' : state.phase === 'thinking' ? '💬 ' : ''
    if (state.note && state.phase !== 'idle') return icon + state.note
    switch (state.phase) {
      case 'acting':
        return '💻 工作中'
      case 'listening':
        return '正在听…'
      case 'thinking':
        return '💬 思考中…'
      case 'speaking':
        return '正在说…'
      default:
        return state.notice ? '' : '待命中'
    }
  }, [state.phase, state.note, state.notice])

  const hasContent = Boolean(state.user || state.assistant)
  const isSpeaking = state.phase === 'speaking'
  const assistantText = clean(state.assistant)

  const onStop = (): void => window.bwu.bubble.stop()
  const onClose = (): void => window.bwu.bubble.close()
  const onPin = (): void => window.bwu.bubble.pin(!state.pinned)
  const copyReply = async (): Promise<void> => {
    const copied = await window.bwu.bubble.copyReply(state.assistant).catch(() => false)
    setCopyFeedback(copied ? '已复制' : '复制失败')
    clearTimeout(copyTimer.current)
    copyTimer.current = setTimeout(() => setCopyFeedback(''), 1500)
  }

  return (
    <div className="bubble-root" data-side={state.side} data-phase={state.phase}>
      <div className="card" ref={cardRef}>
        <header className="card__head">
          <span className="pulse" data-phase={state.phase} />
          <span className="card__name">{state.name}</span>
          <div className="card__actions">
            <button
              className={rtState !== 'off' ? 'rt-btn active' : 'rt-btn'}
              title={rtState !== 'off' ? '关闭实时语音' : '开启全双工实时语音'}
              onClick={() => void window.bwu.realtime.toggle()}
            >
              <span className="rt-btn__dot" />
              <span>实时语音</span>
            </button>
            <button
              className={state.pinned ? 'icon-btn active' : 'icon-btn'}
              title={state.pinned ? '取消固定' : '固定气泡'}
              onClick={onPin}
            >
              <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden>
                <path
                  d="M9.6 1.8 14 6.2l-1.7.5-2.6 2.6.3 2.3-1.2 1.2-2.5-2.5-3 3-.7-.7 3-3L3.1 7.1 4.3 6l2.3.3L9.2 3.7l.4-1.9Z"
                  fill="currentColor"
                />
              </svg>
            </button>
            {!isSpeaking ? (
              <button className="icon-btn" title="关闭" onClick={onClose}>
                <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden>
                  <path d="m4 4 8 8M12 4l-8 8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
                </svg>
              </button>
            ) : null}
          </div>
        </header>
        <div className="card__body" ref={bodyRef}>
          {state.reasoning || state.step ? (
            <div className="proc">
              {state.reasoning ? (
                <div className={state.reasoningOpen ? 'think is-open' : 'think'}>
                  <button
                    className="think__head"
                    onClick={() => setState((p) => ({ ...p, reasoningOpen: !p.reasoningOpen }))}
                  >
                    <span className="think__dot" />
                    <span>💭 思考过程</span>
                    <span className="think__caret">{state.reasoningOpen ? '收起' : '展开'}</span>
                  </button>
                  {state.reasoningOpen ? <pre className="think__body">{state.reasoning}</pre> : null}
                </div>
              ) : null}
              {state.step ? (
                <div className="card__step" data-done={state.step.done} data-ok={state.step.ok}>
                  <span className="card__step-dot" />
                  <span className="card__step-text">
                    {state.step.done ? (state.step.ok ? '已完成' : '失败') : '正在'}：{state.step.text}
                  </span>
                </div>
              ) : null}
            </div>
          ) : null}

          {state.approve ? (
            <div className="approve">
              <span className="approve__title">需要你确认：{state.approve.title}</span>
              <pre className="approve__detail">{state.approve.detail}</pre>
              <div className="approve__actions">
                <button className="approve__ok" onClick={() => window.bwu.agent.approve(state.approve!.id, true)}>
                  允许
                </button>
                <button
                  className="approve__no"
                  onClick={() => window.bwu.agent.approve(state.approve!.id, false)}
                >
                  拒绝
                </button>
                <span className="approve__hint">
                  {rtState !== 'off' ? '实时语音下请点按钮允许，说“拒绝”可取消' : '也可以直接说“同意”'}
                </span>
              </div>
            </div>
          ) : null}
          {state.user ? (
            <div className="row row--user">
              <span className="row__label">你说</span>
              <p className="row__text">{state.user}</p>
            </div>
          ) : null}

          {assistantText ? (
            <div className="row row--ai">
              <div className="reply-heading">
                <span className="row__label">{state.name}</span>
                <button className="reply-copy" type="button" title="复制整条回答" onClick={() => void copyReply()}>
                  <span aria-live="polite">{copyFeedback || '复制'}</span>
                </button>
              </div>
              <p className="row__text row__text--ai" onPointerDown={(e) => {
                if (e.button === 0) window.bwu.bubble.requestFocus()
              }}>
                {assistantText}
                {state.streaming ? <span className="caret" /> : null}
              </p>
            </div>
          ) : null}

          {!hasContent && !state.notice ? (
            <div className="empty">
              <p>{rtState !== 'off' ? '直接开口和我说话' : `按住 ${state.hotkey} 和我说句话`}</p>
              <span>也可以在下面的输入框里打字</span>
            </div>
          ) : null}

          {state.notice ? (
            <div className="notice" data-kind={state.notice.kind}>
              <span>{state.notice.text}</span>
              {state.notice.action ? (
                <button
                  onClick={() =>
                    window.bwu.settings.open(state.notice?.action === 'open-voice' ? 'voice' : undefined)
                  }
                >
                  去设置
                </button>
              ) : null}
            </div>
          ) : null}
        </div>

        {state.phase !== 'listening' ? (
          <div className="composer">
            <input
              ref={inputRef}
              className="composer__input"
              value={draft}
              placeholder={`打字和${state.name}说话…`}
              spellCheck={false}
              onChange={(e) => setDraft(e.target.value)}
              onPointerDown={grabFocus}
              onFocus={() => window.bwu.bubble.requestFocus()}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) submit()
                if (e.key === 'Escape') e.currentTarget.blur()
              }}
            />
            <button className="composer__send" onClick={submit} disabled={!draft.trim()}>
              发送
            </button>
          </div>
        ) : null}

        <footer className="card__foot">
          {state.phase === 'listening' ? (
            <span className="hint-text">
              {rtState !== 'off' ? '正在聆听… 说完自动发送' : `松开 ${state.hotkey} 发送`}
            </span>
          ) : isSpeaking || state.phase === 'thinking' || state.phase === 'acting' ? (
            <>
              <span className="wave" aria-hidden>
                <i />
                <i />
                <i />
                <i />
                <i />
                <i />
                <i />
              </span>
              {isSpeaking ? (
                <span className="hint-text">点击悬浮球停止播报</span>
              ) : (
                <button className="ghost-btn" onClick={onStop}>
                  停止
                </button>
              )}
            </>
          ) : (
            <>
              <span className="hint-text">
                {rtState !== 'off' ? '实时语音中 · 直接说话或打断' : `按住 ${state.hotkey} 继续说`}
              </span>
              {hasContent ? (
                <button
                  className="ghost-btn ghost-btn--sm"
                  title="忘掉之前的对话，重新开始"
                  onClick={() => window.bwu.bubble.clearContext()}
                >
                  清空上下文
                </button>
              ) : null}
            </>
          )}
        </footer>
      </div>
    </div>
  )
}
