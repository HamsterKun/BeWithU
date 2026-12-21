import type { Phase, RealtimeState } from '../../shared/types'
import { AsrGeneration } from '../services/asr-generation'
import type { VadMode } from './vad-client'

const PRE_ROLL_FRAMES = 10 // 10 * 32ms = 320ms
const MAX_PENDING_PCM = 200
const TAIL_GUARD_MS = 200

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
    }
  }

  onSpeechStart(): void {
    if (this.state !== 'standby' || this.paused) return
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
    if (this.state !== 'user_speaking' || this.asrFinishing) return
    const gen = this.asrGen.currentId
    this.deps.onConversationListening(false)

    if (this.asr) {
      void this.finishUtterance(gen, this.asr)
    } else if (this.asrStarting) {
      this.finishRequested = true
    } else {
      this.returnToStandby()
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
    this.asr?.cancel()
    this.asr = null
    this.asrFinishing?.cancel()
    this.asrFinishing = null
    if (this.state === 'user_speaking') {
      this.deps.onConversationListening(false)
      this.setState('standby')
      this.deps.setVadMode('idle')
    }
  }

  private beginUtterance(approvalOnly: boolean): void {
    this.asr?.cancel()
    this.asr = null
    this.asrFinishing?.cancel()
    this.asrFinishing = null

    const gen = this.asrGen.begin()
    this.asrStarting = true
    this.finishRequested = false
    this.approvalOnly = approvalOnly
    this.pendingPcm = [...this.preRoll]
    this.setState('user_speaking')
    if (!approvalOnly) this.deps.onConversationListening(true)

    void this.deps
      .createAsr((partial) => {
        if (this.asrGen.current(gen) && !this.approvalOnly) this.deps.onUserPartial(partial)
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
        this.asrStarting = false
        this.finishRequested = false
        this.pendingPcm = []
        this.deps.onConversationListening(false)
        this.deps.onFatalError(e instanceof Error ? e.message : String(e))
      })
  }

  private async finishUtterance(gen: number, session: RealtimeAsrSession): Promise<void> {
    this.asr = null
    this.asrFinishing = session
    const wasApprovalOnly = this.approvalOnly
    this.approvalOnly = false
    let text = ''
    try {
      text = (await session.finish()).trim()
    } catch (e) {
      if (this.asrGen.current(gen)) {
        this.deps.onFatalError(e instanceof Error ? e.message : String(e))
      }
      return
    } finally {
      if (this.asrFinishing === session) this.asrFinishing = null
    }
    if (!this.asrGen.current(gen)) return

    if (wasApprovalOnly) {
      if (text) this.deps.resolveApprovalText(text)
      if (this.deps.getConversationPhase() === 'idle') {
        this.returnToStandby()
      } else {
        this.deps.setVadMode('barge_in')
        this.setState('responding')
      }
      return
    }

    if (!text) {
      this.returnToStandby()
      return
    }

    this.deps.setVadMode('barge_in')
    this.setState('responding')
    await this.deps.respondFromRealtime(text)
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
