import type { Phase, RealtimeState } from '../../shared/types'
import { IPC } from '../../shared/ipc'
import { settingsStore } from '../store/settings'
import { log } from '../logger'
import { allWindows, broadcastSettings, getBallWindow, sendBubble, showBallWindow, showBubble } from '../windows'
import { VolcAsr } from '../services/asr'
import { LocalAsrSession, modelReady } from '../services/local-asr'
import { conversation } from '../services/pipeline'
import { isApprovalPending } from '../agent/approval'
import { VadClient } from './vad-client'
import { RealtimeSession } from './session'

class RealtimeController {
  private readonly vad = new VadClient()
  private readonly session: RealtimeSession
  private enabling = false
  private enableGen = 0

  constructor() {
    this.session = new RealtimeSession({
      createAsr: async (onPartial) => {
        const s = settingsStore.get()
        if (s.asr.mode === 'local') return new LocalAsrSession()
        const endWindowSize = Math.max(s.realtime.silenceMs + 500, 2000)
        return VolcAsr.create(s.asr, onPartial, { endWindowSize })
      },
      setVadMode: (mode, fromBargeIn) => this.vad.setMode(mode, fromBargeIn),
      resetVad: () => this.vad.reset(),
      onStateChange: (state) => this.broadcastState(state),
      onUserPartial: (text) => sendBubble({ type: 'user', text, final: false }),
      onConversationListening: (active) => conversation.setRealtimeListening(active),
      getConversationPhase: () => conversation.currentPhase,
      interruptConversation: () => conversation.interrupt(),
      respondFromRealtime: (text) => conversation.respondFromRealtime(text),
      isApprovalPending: () => isApprovalPending(),
      resolveApprovalText: (text) => conversation.resolveApprovalText(text),
      onUtteranceDropped: () => conversation.onRealtimeUtteranceDropped(),
      onUtteranceError: (msg) => {
        log('realtime: 本句识别失败', msg)
        showBubble()
        sendBubble({ type: 'notice', notice: { kind: 'error', text: `${msg}（这句没听到，请再说一次）` } })
      },
      onFatalError: (msg) => this.failAndDisable(msg, 'open-voice')
    })
  }

  get active(): boolean {
    return this.session.currentState !== 'off'
  }

  get state(): RealtimeState {
    return this.session.currentState
  }

  async enable(): Promise<RealtimeState> {
    if (this.active || this.enabling) return this.state
    const gen = ++this.enableGen
    this.enabling = true
    const s = settingsStore.get()

    const asrReady =
      s.asr.mode === 'local'
        ? modelReady()
        : s.asr.authMode === 'apikey'
          ? Boolean(s.asr.apiKey.trim())
          : Boolean(s.asr.appId.trim() && s.asr.accessToken.trim())

    if (!asrReady) {
      this.enabling = false
      this.failAndDisable(
        s.asr.mode === 'local'
          ? '还没有下载本地语音识别模型，请先到「设置 → 语音」下载'
          : '还没有填写语音识别凭证，请先到「设置 → 语音」配置',
        'open-voice'
      )
      return 'off'
    }

    try {
      conversation.stopEverything()
      showBallWindow()
      await this.vad.start(s.realtime.silenceMs, {
        onSpeechStart: () => this.session.onSpeechStart(),
        onSpeechEnd: () => this.session.onSpeechEnd(),
        onBargeIn: () => this.session.onBargeIn(),
        onCrash: (msg) => this.failAndDisable(msg)
      })
      if (gen !== this.enableGen) {
        this.vad.stop()
        return 'off'
      }
      this.session.start()
      getBallWindow()?.webContents.send(IPC.realtimeMicStart)
      if (!settingsStore.get().realtime.enabled) {
        broadcastSettings(settingsStore.update({ realtime: { enabled: true } }))
      }
      log('realtime: 已开启全双工模式')
      return this.state
    } catch (e) {
      if (gen !== this.enableGen) return 'off'
      this.failAndDisable(e instanceof Error ? e.message : String(e))
      return 'off'
    } finally {
      if (gen === this.enableGen) this.enabling = false
    }
  }

  disable(syncSetting = true): RealtimeState {
    this.enableGen++
    this.enabling = false
    this.vad.stop()
    if (this.active) {
      getBallWindow()?.webContents.send(IPC.realtimeMicStop)
      this.session.stop()
      conversation.stopEverything()
      log('realtime: 已关闭全双工模式')
    }
    if (syncSetting && settingsStore.get().realtime.enabled) {
      broadcastSettings(settingsStore.update({ realtime: { enabled: false } }))
    }
    return 'off'
  }

  async toggle(target?: boolean): Promise<RealtimeState> {
    const next = target ?? !this.active
    return next ? this.enable() : this.disable()
  }

  handlePcm(pcm: Buffer): void {
    if (!this.active) return
    this.session.pushPcm(pcm)
    this.vad.feedPcm(pcm)
  }

  onMicError(message: string): void {
    this.failAndDisable(`实时语音已关闭：${message}`, 'open-voice')
  }

  onConversationPhase(phase: Phase): void {
    this.session.onConversationPhase(phase)
  }

  cancelUtterance(): void {
    this.session.cancelUtterance()
  }

  pauseForPreview(): void {
    this.session.setPaused(true)
  }

  resumeAfterPreview(): void {
    this.session.setPaused(false)
  }

  onSettingsChanged(opts: {
    silenceChanged: boolean
    silenceMs: number
    micChanged: boolean
    asrModeChanged: boolean
  }): void {
    if (!this.active) return
    if (opts.silenceChanged) {
      this.session.cancelUtterance()
      this.vad.updateSilenceMs(opts.silenceMs)
    }
    if (opts.asrModeChanged) this.session.cancelUtterance()
    if (opts.micChanged) {
      getBallWindow()?.webContents.send(IPC.realtimeMicStop)
      getBallWindow()?.webContents.send(IPC.realtimeMicStart)
    }
  }

  dispose(): void {
    this.disable(false)
  }

  private failAndDisable(message: string, action?: 'open-settings' | 'open-voice'): void {
    log('realtime: 错误并关闭', message)
    this.disable(true)
    showBubble()
    sendBubble({ type: 'notice', notice: { kind: 'error', text: message, action } })
  }

  private broadcastState(state: RealtimeState): void {
    for (const win of allWindows()) {
      win.webContents.send(IPC.realtimeState, state)
    }
  }
}

export const realtimeController = new RealtimeController()
