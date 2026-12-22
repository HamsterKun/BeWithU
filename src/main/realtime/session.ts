import type { Phase, RealtimeState } from '../../shared/types'
import { AsrGeneration } from '../services/asr-generation'
import type { VadMode } from './vad-client'

const PRE_ROLL_FRAMES = 10 // 10 * 32ms = 320ms
const MAX_PENDING_PCM = 200
const TAIL_GUARD_MS = 200
/** 偶发的识别失败只丢这一句；连续这么多句都失败才关闭实时语音 */
const MAX_CONSECUTIVE_FAILURES = 3

/** 停顿前后两段识别结果拼成一句，英文之间补空格 */
function joinText(a: string, b: string): string {
  return /[\w,.!?;:]$/.test(a) && /^\w/.test(b) ? `${a} ${b}` : a + b
}

export interface RealtimeAsrSession {
  sendAudio(pcm: Buffer): void
  finish(): Promise<string>
  cancel(): void
}

export interface RealtimeSessionDeps {
  createAsr(onPartial: (text: string) => void): Promise<RealtimeAsrSession>
  setVadMode(mode: VadMode, fromBargeIn?: boolean): void
  resetVad(): void
  onStateChange(state: RealtimeState): void
  onUserPartial(text: string): void
  onConversationListening(active: boolean): void
  getConversationPhase(): Phase
  interruptConversation(): void
  respondFromRealtime(text: string): Promise<void>
  isApprovalPending(): boolean
  resolveApprovalText(text: string): boolean
  /** 这句话没有得到可用内容（噪音 / 识别失败） */
  onUtteranceDropped(): void
  /** 单句识别失败，实时语音继续 */
  onUtteranceError(message: string): void
  onFatalError(message: string): void
}

export class RealtimeSession {
  private state: RealtimeState = 'off'
  private preRoll: Buffer[] = []
  private readonly asrGen = new AsrGeneration()
  private asr: RealtimeAsrSession | null = null
  private asrFinishing: RealtimeAsrSession | null = null
  private pendingPcm: Buffer[] = []
  private asrStarting = false
  private finishRequested = false
  private approvalOnly = false
  /** 上一段还在出识别结果时用户又开口：先攒着，结果回来后接成同一句 */
  private resumePcm: Buffer[] | null = null
  private resumeEnded = false
  private carryText = ''
  private failures = 0
  private tailTimer: NodeJS.Timeout | null = null
  private paused = false
  private readonly deps: RealtimeSessionDeps

  constructor(deps: RealtimeSessionDeps) {
    this.deps = deps
  }

  get currentState(): RealtimeState {
    return this.state
  }

  start(): void {
    this.clearTailTimer()
    this.preRoll = []
    this.cancelUtterance()
    this.paused = false
    this.failures = 0
    this.deps.setVadMode('idle')
    this.setState('standby')
  }

  stop(): void {
    this.clearTailTimer()
    this.preRoll = []
    this.cancelUtterance()
    this.paused = false
    this.setState('off')
  }

  setPaused(paused: boolean): void {
    if (this.state === 'off' || this.paused === paused) return
    this.paused = paused
    if (paused) {
      this.clearTailTimer()
      this.cancelUtterance()
      this.preRoll = []
      this.deps.resetVad()
    } else if (this.deps.getConversationPhase() === 'idle') {
      this.returnToStandby()
    }
  }

  pushPcm(pcm: Buffer): void {
    if (this.state === 'off' || this.paused) return
    this.preRoll.push(pcm)
    if (this.preRoll.length > PRE_ROLL_FRAMES) this.preRoll.shift()

    if (this.state === 'user_speaking') {
      if (this.asr) this.asr.sendAudio(pcm)
      else if (this.asrStarting && this.pendingPcm.length < MAX_PENDING_PCM) this.pendingPcm.push(pcm)
      else if (this.resumePcm && this.resumePcm.length < MAX_PENDING_PCM) this.resumePcm.push(pcm)
    }
  }

  onSpeechStart(): void {
    if (this.paused) return
    if (this.state === 'user_speaking' && this.asrFinishing && !this.approvalOnly) {
      this.resumePcm ??= [...this.preRoll]
      this.resumeEnded = false
      return
    }
    if (this.state !== 'standby') return
    this.beginUtterance(false)
  }

  onBargeIn(): void {
    if (this.paused) return
    if (this.state !== 'responding' && this.state !== 'ai_speaking' && this.state !== 'tail_guard') return
    this.clearTailTimer()

    if (this.deps.isApprovalPending()) {
      this.deps.setVadMode('idle', true)
      this.beginUtterance(true)
      return
    }

    this.deps.interruptConversation()
    this.deps.setVadMode('idle', true)
    this.beginUtterance(false)
  }

  onSpeechEnd(): void {
    if (this.state !== 'user_speaking') return
    if (this.asrFinishing) {
      if (this.resumePcm) this.resumeEnded = true
      return
    }
    const gen = this.asrGen.currentId
    this.deps.onConversationListening(false)

    if (this.asr) {
      void this.finishUtterance(gen, this.asr)
    } else if (this.asrStarting) {
      this.finishRequested = true
    } else {
      // 建连已失败，等用户说完才走到这里
      this.dropUtterance()
    }
  }

  onConversationPhase(phase: Phase): void {
    if (this.state === 'off' || this.paused) return
    if (phase === 'thinking' || phase === 'acting') {
      this.clearTailTimer()
      if (this.state !== 'user_speaking') {
        this.deps.setVadMode('barge_in')
        this.setState('responding')
      }
      return
    }
    if (phase === 'speaking') {
      if (this.state === 'user_speaking') return
      this.clearTailTimer()
      this.deps.setVadMode('barge_in')
      this.setState('ai_speaking')
      return
    }
    if (phase === 'idle') {
      if (this.state === 'ai_speaking') {
        this.enterTailGuard()
      } else if (this.state === 'responding') {
        this.returnToStandby()
      }
    }
  }

  cancelUtterance(): void {
    this.asrGen.invalidate()
    this.asrStarting = false
    this.finishRequested = false
    this.approvalOnly = false
    this.pendingPcm = []
    this.resumePcm = null
    this.carryText = ''
    this.asr?.cancel()
    this.asr = null
    this.asrFinishing?.cancel()
    this.asrFinishing = null
    if (this.state === 'user_speaking') {
      this.deps.onConversationListening(false)
      this.settle()
    }
  }

  private beginUtterance(
    approvalOnly: boolean,
    resume?: { carry: string; pcm: Buffer[]; ended: boolean }
  ): void {
    this.asr?.cancel()
    this.asr = null
    this.asrFinishing?.cancel()
    this.asrFinishing = null

    const gen = this.asrGen.begin()
    this.asrStarting = true
    this.finishRequested = resume?.ended ?? false
    this.approvalOnly = approvalOnly
    this.pendingPcm = resume?.pcm ?? [...this.preRoll]
    this.resumePcm = null
    this.carryText = resume?.carry ?? ''
    this.setState('user_speaking')
    // 说完了的续段不必再显示"正在聆听"
    if (!approvalOnly && !this.finishRequested) this.deps.onConversationListening(true)
    if (this.carryText) this.deps.onUserPartial(this.carryText)

    void this.deps
      .createAsr((partial) => {
        if (this.asrGen.current(gen) && !this.approvalOnly) {
          this.deps.onUserPartial(joinText(this.carryText, partial))
        }
      })
      .then((session) => {
        if (!this.asrGen.current(gen)) {
          session.cancel()
          return
        }
        this.asrStarting = false
        this.asr = session
        for (const chunk of this.pendingPcm) session.sendAudio(chunk)
        this.pendingPcm = []
        if (this.finishRequested) {
          this.finishRequested = false
          void this.finishUtterance(gen, session)
        }
      })
      .catch((e: unknown) => {
        if (!this.asrGen.current(gen)) return
        const ended = this.finishRequested
        this.asrStarting = false
        this.finishRequested = false
        this.pendingPcm = []
        this.deps.onConversationListening(false)
        this.reportFailure(e)
        if (!this.asrGen.current(gen)) return
        if (this.carryText) void this.deliver(this.carryText)
        // 还在说就等说完再回待命，否则同一句话会反复触发重连
        else if (ended) this.dropUtterance()
      })
  }

  private async finishUtterance(gen: number, session: RealtimeAsrSession): Promise<void> {
    this.asr = null
    this.asrFinishing = session
    let text = ''
    let failure: { error: unknown } | null = null
    try {
      text = (await session.finish()).trim()
    } catch (error) {
      failure = { error }
    } finally {
      if (this.asrFinishing === session) this.asrFinishing = null
    }
    if (!this.asrGen.current(gen)) return
    if (failure) {
      this.reportFailure(failure.error)
      if (!this.asrGen.current(gen)) return
    } else {
      this.failures = 0
    }

    if (this.approvalOnly) {
      this.approvalOnly = false
      if (text) this.deps.resolveApprovalText(text)
      this.settle()
      return
    }

    const full = joinText(this.carryText, text)
    if (this.resumePcm) {
      this.beginUtterance(false, { carry: full, pcm: this.resumePcm, ended: this.resumeEnded })
      return
    }
    await this.deliver(full)
  }

  private async deliver(text: string): Promise<void> {
    this.carryText = ''
    if (!text) {
      this.dropUtterance()
      return
    }
    this.deps.setVadMode('barge_in')
    this.setState('responding')
    await this.deps.respondFromRealtime(text)
  }

  private reportFailure(e: unknown): void {
    const message = e instanceof Error ? e.message : String(e)
    this.failures++
    if (this.failures < MAX_CONSECUTIVE_FAILURES) {
      this.deps.onUtteranceError(message)
      return
    }
    this.failures = 0
    this.deps.onFatalError(message)
  }

  private dropUtterance(): void {
    const approvalOnly = this.approvalOnly
    this.approvalOnly = false
    this.settle()
    if (!approvalOnly) this.deps.onUtteranceDropped()
  }

  /** 一句话处理完后，按对话此刻的状态归位：审批期间 Agent 仍在跑，不能退回待命 */
  private settle(): void {
    if (this.deps.getConversationPhase() === 'idle') {
      this.returnToStandby()
      return
    }
    this.deps.setVadMode('barge_in')
    this.setState('responding')
  }

  private enterTailGuard(): void {
    this.clearTailTimer()
    this.deps.setVadMode('barge_in')
    this.setState('tail_guard')
    this.tailTimer = setTimeout(() => {
      this.tailTimer = null
      if (this.state === 'tail_guard') this.returnToStandby()
    }, TAIL_GUARD_MS)
  }

  private returnToStandby(): void {
    this.clearTailTimer()
    this.deps.setVadMode('idle')
    this.setState('standby')
  }

  private clearTailTimer(): void {
    if (this.tailTimer) clearTimeout(this.tailTimer)
    this.tailTimer = null
  }

  private setState(next: RealtimeState): void {
    if (this.state === next) return
    this.state = next
    this.deps.onStateChange(next)
  }
}
