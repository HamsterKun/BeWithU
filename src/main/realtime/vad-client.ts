import { app, utilityProcess } from 'electron'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { log } from '../logger'

export type VadMode = 'idle' | 'barge_in'

export interface VadEvents {
  onSpeechStart(): void
  onSpeechEnd(): void
  onBargeIn(): void
  onCrash(message: string): void
}

export function vadModelPath(): string {
  return app.isPackaged
    ? join(process.resourcesPath, 'silero_vad.onnx')
    : join(app.getAppPath(), 'resources', 'silero_vad.onnx')
}

export class VadClient {
  private child: Electron.UtilityProcess | null = null

  async start(silenceMs: number, events: VadEvents): Promise<void> {
    const modelPath = vadModelPath()
    if (!existsSync(modelPath)) throw new Error('缺少 Silero VAD 模型文件（silero_vad.onnx）')

    this.stop()
    const entry = join(__dirname, 'realtime-vad-worker.js')
    const child = utilityProcess.fork(entry, [], { serviceName: 'BeWithU Realtime VAD' })
    this.child = child

    await new Promise<void>((resolve, reject) => {
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        this.stop()
        reject(new Error('实时语音 VAD 初始化超时'))
      }, 15000)

      child.on('message', (msg: any) => {
        if (msg.type === 'ready' && !settled) {
          settled = true
          clearTimeout(timer)
          resolve()
          return
        }
        if (msg.type === 'init-error' && !settled) {
          settled = true
          clearTimeout(timer)
          this.stop()
          reject(new Error(msg.message || 'VAD 初始化失败'))
          return
        }
        if (msg.type === 'speech-start') events.onSpeechStart()
        else if (msg.type === 'speech-end') events.onSpeechEnd()
        else if (msg.type === 'barge-in') events.onBargeIn()
      })

      child.on('exit', (code) => {
        const active = this.child === child
        if (active) this.child = null
        if (!settled) {
          settled = true
          clearTimeout(timer)
          reject(new Error(`VAD 进程异常退出 (${code})`))
        } else if (active) {
          log('realtime: vad-worker 意外退出', code)
          events.onCrash(`实时语音检测进程异常退出 (${code})`)
        }
      })

      child.postMessage({ type: 'init', modelPath, silenceMs })
    })
  }

  feedPcm(pcm: Buffer): void {
    if (!this.child) return
    const len = pcm.byteLength >> 1
    const samples = new Float32Array(len)
    for (let i = 0; i < len; i++) samples[i] = pcm.readInt16LE(i * 2) / 32768
    this.child.postMessage({ type: 'audio', samples })
  }

  setMode(mode: VadMode, fromBargeIn = false): void {
    this.child?.postMessage({ type: 'mode', mode, fromBargeIn })
  }

  updateSilenceMs(silenceMs: number): void {
    this.child?.postMessage({ type: 'config', silenceMs })
  }

  reset(): void {
    this.child?.postMessage({ type: 'reset' })
  }

  stop(): void {
    if (!this.child) return
    const child = this.child
    this.child = null
    try {
      child.postMessage({ type: 'dispose' })
      child.kill()
    } catch {
      /* ignore */
    }
  }
}
