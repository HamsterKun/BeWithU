import { initSherpa } from '../services/sherpa-loader'

const port = (process as unknown as { parentPort: { on: Function; postMessage: Function } }).parentPort

const SAMPLE_RATE = 16000
const PRE_ROLL_FRAMES = 10
const IDLE_THRESHOLD = 0.55
const BARGE_IN_THRESHOLD = 0.7
const BARGE_IN_MIN_SPEECH_SEC = 0.25
/** 超过这个时长 sherpa 会把判停压到 0.1s 强行断句；默认 20s 会截断长句，这里对齐按住说话的 60s 上限 */
const MAX_SPEECH_SEC = 60

type VadMode = 'idle' | 'barge_in'

let sherpa: any = null
let modelPath = ''
let idleVad: any = null
let bargeInVad: any = null
let mode: VadMode = 'idle'
let speaking = false
let bargeInTriggered = false
let silenceThresholdSamples = Math.round(SAMPLE_RATE * 0.7)
let silenceSamplesSinceBargeIn = -1
const recentFrames: Float32Array[] = []

function makeVad(threshold: number, minSilenceDuration: number, minSpeechDuration: number): any {
  return new sherpa.Vad(
    {
      sileroVad: {
        model: modelPath,
        threshold,
        minSilenceDuration,
        minSpeechDuration,
        maxSpeechDuration: MAX_SPEECH_SEC,
        windowSize: 512
      },
      sampleRate: SAMPLE_RATE,
      debug: 0,
      numThreads: 1
    },
    MAX_SPEECH_SEC + 10
  )
}

function buildInstances(silenceMs: number): void {
  silenceThresholdSamples = Math.round((silenceMs / 1000) * SAMPLE_RATE)
  idleVad = makeVad(IDLE_THRESHOLD, silenceMs / 1000, 0.12)
  bargeInVad = makeVad(BARGE_IN_THRESHOLD, 0.4, BARGE_IN_MIN_SPEECH_SEC)
  speaking = false
  bargeInTriggered = false
  silenceSamplesSinceBargeIn = -1
}

function handleAudio(samples: Float32Array): void {
  recentFrames.push(samples)
  if (recentFrames.length > PRE_ROLL_FRAMES) recentFrames.shift()

  if (mode === 'barge_in') {
    bargeInVad.acceptWaveform(samples)
    if (bargeInVad.isDetected() && !bargeInTriggered) {
      bargeInTriggered = true
      port.postMessage({ type: 'barge-in' })
    }
    while (!bargeInVad.isEmpty()) bargeInVad.pop()
    return
  }

  idleVad.acceptWaveform(samples)
  if (idleVad.isDetected() && !speaking) {
    speaking = true
    silenceSamplesSinceBargeIn = -1
    port.postMessage({ type: 'speech-start' })
  }
  while (!idleVad.isEmpty()) {
    idleVad.pop()
    speaking = false
    silenceSamplesSinceBargeIn = -1
    port.postMessage({ type: 'speech-end' })
  }

  if (!speaking && silenceSamplesSinceBargeIn >= 0) {
    silenceSamplesSinceBargeIn += samples.length
    if (silenceSamplesSinceBargeIn >= silenceThresholdSamples) {
      silenceSamplesSinceBargeIn = -1
      port.postMessage({ type: 'speech-end' })
    }
  }
}

port.on('message', (event: { data: any }) => {
  const msg = event.data
  if (msg.type === 'init') {
    try {
      sherpa = initSherpa(__dirname)
      modelPath = msg.modelPath
      buildInstances(msg.silenceMs)
      port.postMessage({ type: 'ready' })
    } catch (e) {
      port.postMessage({ type: 'init-error', message: e instanceof Error ? e.message : String(e) })
    }
    return
  }

  if (msg.type === 'config') {
    buildInstances(msg.silenceMs)
    return
  }

  if (msg.type === 'mode') {
    mode = msg.mode
    speaking = false
    bargeInTriggered = false
    idleVad.reset()
    bargeInVad.reset()
    silenceSamplesSinceBargeIn = msg.mode === 'idle' && msg.fromBargeIn ? 0 : -1
    if (msg.mode === 'idle' && msg.fromBargeIn) {
      for (const f of recentFrames) {
        idleVad.acceptWaveform(f)
        while (!idleVad.isEmpty()) idleVad.pop()
      }
      speaking = idleVad.isDetected()
      if (speaking) silenceSamplesSinceBargeIn = -1
    }
    return
  }

  if (msg.type === 'reset') {
    speaking = false
    bargeInTriggered = false
    silenceSamplesSinceBargeIn = -1
    recentFrames.length = 0
    idleVad.reset()
    bargeInVad.reset()
    return
  }

  if (msg.type === 'audio') {
    const samples = msg.samples instanceof Float32Array ? msg.samples : new Float32Array(msg.samples)
    handleAudio(samples)
    return
  }

  if (msg.type === 'dispose') {
    idleVad = null
    bargeInVad = null
    process.exit(0)
  }
})
