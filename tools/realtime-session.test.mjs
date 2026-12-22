import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { test } from 'node:test'

registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith('.') && !/\.[cm]?[jt]s$/.test(specifier)) {
      return next(`${specifier}.ts`, context)
    }
    return next(specifier, context)
  }
})

const { RealtimeSession } = await import('../src/main/realtime/session.ts')

const frame = (id) => Buffer.from([id, 0])
const flush = () => new Promise((resolve) => setImmediate(resolve))

function createHarness(opts = {}) {
  const states = []
  const vadModes = []
  const partials = []
  const listening = []
  const responded = []
  const approvals = []
  const fatalErrors = []
  const asrSessions = []

  const ctrl = {
    phase: opts.phase ?? 'idle',
    approvalPending: opts.approvalPending ?? false,
    finishText: opts.finishText ?? '你好',
    vadResets: 0,
    interrupts: 0
  }

  const makeAsr = (onPartial) => {
    const asr = {
      sent: [],
      finishCalls: 0,
      cancelCalls: 0,
      emitPartial: (text) => onPartial(text),
      sendAudio: (pcm) => asr.sent.push(pcm),
      finish: () => {
        asr.finishCalls++
        return opts.onFinish ? opts.onFinish(asr) : Promise.resolve(ctrl.finishText)
      },
      cancel: () => {
        asr.cancelCalls++
      }
    }
    asrSessions.push(asr)
    return asr
  }

  const session = new RealtimeSession({
    createAsr: (onPartial) => (opts.createAsr ? opts.createAsr(onPartial, makeAsr) : Promise.resolve(makeAsr(onPartial))),
    setVadMode: (mode, fromBargeIn) => vadModes.push({ mode, fromBargeIn }),
    resetVad: () => {
      ctrl.vadResets++
    },
    onStateChange: (state) => states.push(state),
    onUserPartial: (text) => partials.push(text),
    onConversationListening: (active) => listening.push(active),
    getConversationPhase: () => ctrl.phase,
    interruptConversation: () => {
      ctrl.interrupts++
    },
    respondFromRealtime: async (text) => {
      responded.push(text)
    },
    isApprovalPending: () => ctrl.approvalPending,
    resolveApprovalText: (text) => {
      approvals.push(text)
      return true
    },
    onFatalError: (message) => fatalErrors.push(message)
  })

  return { session, ctrl, states, vadModes, partials, listening, responded, approvals, fatalErrors, asrSessions }
}

test('normal turn flushes 10-frame pre-roll and guards 200ms tail before standby', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const h = createHarness({ finishText: '  你好世界  ' })

  h.session.start()
  assert.equal(h.session.currentState, 'standby')

  for (let i = 0; i < 12; i++) h.session.pushPcm(frame(i))
  h.session.onSpeechStart()
  await flush()

  h.session.pushPcm(frame(12))
  h.asrSessions[0].emitPartial('你好')
  h.session.onSpeechEnd()
  await flush()

  assert.equal(h.session.currentState, 'responding')
  assert.deepEqual(h.responded, ['你好世界'])
  assert.deepEqual(h.partials, ['你好'])
  assert.deepEqual(h.listening, [true, false])
  assert.deepEqual(
    h.asrSessions[0].sent.map((b) => b[0]),
    [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]
  )

  h.session.onConversationPhase('speaking')
  assert.equal(h.session.currentState, 'ai_speaking')

  h.session.onConversationPhase('idle')
  assert.equal(h.session.currentState, 'tail_guard')

  t.mock.timers.tick(199)
  assert.equal(h.session.currentState, 'tail_guard')

  t.mock.timers.tick(1)
  assert.equal(h.session.currentState, 'standby')
  assert.deepEqual(h.states, ['standby', 'user_speaking', 'responding', 'ai_speaking', 'tail_guard', 'standby'])
  assert.deepEqual(h.vadModes.at(-1), { mode: 'idle', fromBargeIn: undefined })
})

test('short utterance finishing before async createAsr resolves still flushes pendingPcm and responds', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const h = createHarness({
    finishText: '好的',
    createAsr: (onPartial, makeAsr) =>
      new Promise((resolve) => {
        setTimeout(() => resolve(makeAsr(onPartial)), 100)
      })
  })

  h.session.start()
  h.session.pushPcm(frame(1))
  h.session.pushPcm(frame(2))
  h.session.onSpeechStart()
  h.session.pushPcm(frame(3))
  h.session.pushPcm(frame(4))
  h.session.onSpeechEnd()

  assert.equal(h.session.currentState, 'user_speaking')
  assert.equal(h.asrSessions.length, 0)
  assert.deepEqual(h.responded, [])

  t.mock.timers.tick(100)
  await flush()

  assert.equal(h.asrSessions.length, 1)
  assert.deepEqual(
    h.asrSessions[0].sent.map((b) => b[0]),
    [1, 2, 3, 4]
  )
  assert.equal(h.asrSessions[0].finishCalls, 1)
  assert.deepEqual(h.responded, ['好的'])
  assert.equal(h.session.currentState, 'responding')
})

test('barge-in during ai_speaking interrupts playback, switches VAD with fromBargeIn=true, and sends pre-roll', async () => {
  const h = createHarness({ finishText: '停一下' })

  h.session.start()
  h.session.onConversationPhase('speaking')
  assert.equal(h.session.currentState, 'ai_speaking')

  h.session.pushPcm(frame(10))
  h.session.pushPcm(frame(11))
  h.session.pushPcm(frame(12))
  h.session.onBargeIn()
  await flush()

  assert.equal(h.ctrl.interrupts, 1)
  assert.equal(h.session.currentState, 'user_speaking')
  assert.deepEqual(h.vadModes.at(-1), { mode: 'idle', fromBargeIn: true })

  h.session.pushPcm(frame(13))
  h.session.onSpeechEnd()
  await flush()

  assert.deepEqual(
    h.asrSessions[0].sent.map((b) => b[0]),
    [10, 11, 12, 13]
  )
  assert.deepEqual(h.responded, ['停一下'])
  assert.equal(h.session.currentState, 'responding')
})

test('voice approval during pendingApproval does not interrupt agent and returns to standby if session became idle', async () => {
  const h = createHarness({ phase: 'acting', approvalPending: true, finishText: '同意' })

  h.session.start()
  h.session.onConversationPhase('acting')
  assert.equal(h.session.currentState, 'responding')

  h.session.onBargeIn()
  await flush()
  h.asrSessions[0].emitPartial('同')
  h.session.onSpeechEnd()
  await flush()

  assert.equal(h.ctrl.interrupts, 0)
  assert.deepEqual(h.partials, [])
  assert.deepEqual(h.listening, [false])
  assert.deepEqual(h.approvals, ['同意'])
  assert.deepEqual(h.responded, [])
  assert.equal(h.session.currentState, 'responding')
  assert.deepEqual(h.vadModes.at(-1), { mode: 'barge_in', fromBargeIn: undefined })

  // 审批等待期间会话超时/结束回到 idle 时，语音确认结束后应回到 standby 而非卡在 responding
  h.session.onBargeIn()
  await flush()
  h.ctrl.phase = 'idle'
  h.session.onSpeechEnd()
  await flush()

  assert.equal(h.ctrl.interrupts, 0)
  assert.deepEqual(h.approvals, ['同意', '同意'])
  assert.deepEqual(h.responded, [])
  assert.equal(h.session.currentState, 'standby')
  assert.deepEqual(h.vadModes.at(-1), { mode: 'idle', fromBargeIn: undefined })
})

test('duplicate onSpeechEnd during finishUtterance is ignored and cancelUtterance cancels asrFinishing', async () => {
  let resolveFinish
  const h = createHarness({
    onFinish: () =>
      new Promise((resolve) => {
        resolveFinish = resolve
      })
  })

  h.session.start()
  h.session.onSpeechStart()
  await flush()

  h.session.onSpeechEnd()
  h.session.onSpeechEnd()

  assert.equal(h.asrSessions[0].finishCalls, 1)
  assert.deepEqual(h.listening, [true, false])
  assert.equal(h.session.currentState, 'user_speaking')

  h.session.cancelUtterance()
  assert.equal(h.asrSessions[0].cancelCalls, 1)
  assert.equal(h.session.currentState, 'standby')

  resolveFinish('迟到的转写')
  await flush()
  assert.deepEqual(h.responded, [])
  assert.equal(h.session.currentState, 'standby')
})

test('late speaking phase event during user_speaking is ignored without overwriting state or leaking ASR', async () => {
  const h = createHarness({ finishText: '继续说' })

  h.session.start()
  h.session.onSpeechStart()
  await flush()
  const vadCountBefore = h.vadModes.length

  h.session.onConversationPhase('speaking')
  assert.equal(h.session.currentState, 'user_speaking')
  assert.equal(h.asrSessions[0].cancelCalls, 0)
  assert.equal(h.vadModes.length, vadCountBefore)

  h.session.pushPcm(frame(7))
  h.session.onSpeechEnd()
  await flush()

  assert.deepEqual(
    h.asrSessions[0].sent.map((b) => b[0]),
    [7]
  )
  assert.deepEqual(h.responded, ['继续说'])
  assert.equal(h.session.currentState, 'responding')
})

test('setPaused(true) cancels active utterance and ignores PCM, phase, and VAD events until resumed', async () => {
  const h = createHarness({ finishText: '恢复后的话' })

  h.session.start()
  h.session.pushPcm(frame(1))
  h.session.onSpeechStart()
  await flush()

  h.session.setPaused(true)
  assert.equal(h.asrSessions[0].cancelCalls, 1)
  assert.equal(h.ctrl.vadResets, 1)
  assert.equal(h.session.currentState, 'standby')

  h.session.pushPcm(frame(99))
  h.session.onSpeechStart()
  h.session.onConversationPhase('speaking')
  h.session.onBargeIn()
  await flush()

  assert.equal(h.asrSessions.length, 1)
  assert.equal(h.ctrl.interrupts, 0)
  assert.equal(h.session.currentState, 'standby')

  h.session.setPaused(false)
  h.session.pushPcm(frame(42))
  h.session.onSpeechStart()
  await flush()
  h.session.onSpeechEnd()
  await flush()

  assert.equal(h.asrSessions.length, 2)
  assert.deepEqual(
    h.asrSessions[1].sent.map((b) => b[0]),
    [42]
  )
  assert.deepEqual(h.responded, ['恢复后的话'])
  assert.equal(h.session.currentState, 'responding')
})

test('setPaused(false) returns to standby when conversation became idle while paused during ai_speaking', async () => {
  const h = createHarness({ finishText: '试听后说话' })

  h.session.start()
  h.ctrl.phase = 'speaking'
  h.session.onConversationPhase('speaking')
  assert.equal(h.session.currentState, 'ai_speaking')

  h.session.setPaused(true)
  h.ctrl.phase = 'idle'
  h.session.onConversationPhase('idle')
  assert.equal(h.session.currentState, 'ai_speaking')

  h.session.setPaused(false)
  assert.equal(h.session.currentState, 'standby')
  assert.deepEqual(h.vadModes.at(-1), { mode: 'idle', fromBargeIn: undefined })

  h.session.onSpeechStart()
  await flush()
  h.session.onSpeechEnd()
  await flush()
  assert.deepEqual(h.responded, ['试听后说话'])
})
