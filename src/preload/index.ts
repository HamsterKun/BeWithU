import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import { IPC, type AgentProgress, type BubbleUpdate, type GrabRequest } from '../shared/ipc'
import type {
  AudioChunk,
  BallMenuItem,
  Phase,
  PublicSettings,
  RealtimeState,
  SettingsPatch,
  TestResult
} from '../shared/types'

function on<T = unknown>(channel: string, cb: (payload: T) => void): () => void {
  const listener = (_e: IpcRendererEvent, payload: T): void => cb(payload)
  ipcRenderer.on(channel, listener)
  return () => ipcRenderer.removeListener(channel, listener)
}

const invoke = <T>(channel: string, ...args: unknown[]): Promise<T> =>
  ipcRenderer.invoke(channel, ...args) as Promise<T>

const api = {
  settings: {
    get: () => invoke<PublicSettings>(IPC.settingsGet),
    update: (patch: SettingsPatch) => invoke<PublicSettings>(IPC.settingsUpdate, patch),
    reset: () => invoke<PublicSettings>(IPC.settingsReset),
    onChanged: (cb: (s: PublicSettings) => void) => on<PublicSettings>(IPC.settingsChanged, cb),
    testLlm: () => invoke<TestResult>(IPC.settingsTestLlm),
    testTts: (text?: string) => invoke<TestResult>(IPC.settingsTestTts, text),
    installDsh: () => invoke<TestResult>(IPC.dshInstall),
    dshSessions: () => invoke<import('../shared/types').DshConnectionInfo>(IPC.dshSessions),
    previewVoice: (speaker: string, resourceId: string) =>
      invoke<TestResult>(IPC.settingsPreviewVoice, speaker, resourceId),
    testAsr: () => invoke<TestResult>(IPC.settingsTestAsr),
    pickImage: () => invoke<string | null>(IPC.settingsPickImage),
    pickDir: () => invoke<string | null>(IPC.appPickDir),
    clearHistory: () => invoke<void>(IPC.settingsClearHistory),
    appInfo: () => invoke(IPC.settingsAppInfo),
    revealSecret: (path: string) => invoke<string>(IPC.settingsRevealSecret, path),
    contextInfo: () => invoke(IPC.contextGet),
    contextCompact: () => invoke<TestResult>(IPC.contextCompact),
    captureTest: () => invoke(IPC.visionCapture),
    asrModelStatus: () => invoke(IPC.asrModelStatus),
    asrModelDownload: () => invoke(IPC.asrModelDownload),
    asrModelDelete: () => invoke(IPC.asrModelDelete),
    onAsrModelProgress: (cb: (p: unknown) => void) => on(IPC.asrModelProgress, cb),
    asrLocalWarmup: () => invoke<TestResult>(IPC.asrLocalWarmup),
    restartHotkey: () => invoke<void>(IPC.settingsRestartHotkey),
    openDataDir: () => invoke<void>(IPC.settingsOpenDataDir),
    dataDirInfo: () => invoke(IPC.dataDirGet),
    changeDataDir: () => invoke(IPC.dataDirChange),
    resetDataDir: () => invoke(IPC.dataDirReset),
    open: (tab?: string) => invoke<void>(IPC.settingsOpen, tab),
    captureHotkey: () => invoke<string>(IPC.hotkeyCapture),
    onFocusTab: (cb: (tab: string) => void) => on<string>(IPC.settingsFocusTab, cb),
    onHotkeyCaptured: (cb: (chord: string) => void) => on<string>('hotkey:captured', cb)
  },
  ball: {
    dragStart: () => ipcRenderer.send(IPC.ballDragStart),
    dragEnd: () => ipcRenderer.send(IPC.ballDragEnd),
    click: (moved: boolean) => ipcRenderer.send(IPC.ballClick, moved),
    contextMenu: () => ipcRenderer.send(IPC.ballContextMenu),
    toggleBubble: () => ipcRenderer.send(IPC.ballBubbleToggle),
    resetPosition: () => ipcRenderer.send(IPC.ballResetPosition),
    reportError: (message: string) => ipcRenderer.send(IPC.voiceError, message),
    onPhase: (cb: (p: Phase) => void) => on<Phase>(IPC.ballPhase, cb),
    onAgent: (cb: (p: AgentProgress) => void) => on<AgentProgress>(IPC.agentProgress, cb),
    onSettings: (cb: (s: PublicSettings) => void) => on<PublicSettings>(IPC.settingsChanged, cb),
    onRecStart: (cb: () => void) => on(IPC.voiceRecStart, cb),
    onRecStop: (cb: () => void) => on(IPC.voiceRecStop, cb),
    onAudio: (cb: (c: AudioChunk) => void) => on<AudioChunk>(IPC.audioChunk, cb),
    onAudioEnd: (cb: () => void) => on(IPC.audioEnd, cb),
    onAudioStop: (cb: () => void) => on(IPC.audioStop, cb),
    sendPcm: (buf: ArrayBuffer) => ipcRenderer.send(IPC.voicePcm, buf),
    audioDrained: () => ipcRenderer.send(IPC.audioDrained),
    onGrab: (cb: (request: GrabRequest) => void) => on<GrabRequest>(IPC.visionGrab, cb),
    grabResult: (result: unknown) => ipcRenderer.send(IPC.visionGrabResult, result),
    onRealtimeMicStart: (cb: () => void) => on(IPC.realtimeMicStart, cb),
    onRealtimeMicStop: (cb: () => void) => on(IPC.realtimeMicStop, cb),
    onRealtimeState: (cb: (state: RealtimeState) => void) => on<RealtimeState>(IPC.realtimeState, cb),
    sendRealtimePcm: (buf: ArrayBuffer) => ipcRenderer.send(IPC.realtimePcm, buf),
    reportRealtimeError: (message: string) => ipcRenderer.send(IPC.realtimeError, message)
  },
  menu: {
    onItems: (cb: (items: BallMenuItem[]) => void) => on<BallMenuItem[]>(IPC.menuItems, cb),
    onMeasure: (cb: () => void) => on(IPC.menuMeasure, cb),
    resize: (w: number, h: number) => ipcRenderer.send(IPC.menuResize, w, h),
    pick: (id: string) => ipcRenderer.send(IPC.menuPick, id),
    close: () => ipcRenderer.send(IPC.menuClose)
  },
  /** Agent 设置页数据 */
  agentTools: {
    list: () => ipcRenderer.invoke(IPC.agentToolsList),
    runs: () => ipcRenderer.invoke(IPC.agentRuns),
    clearRuns: () => ipcRenderer.invoke(IPC.agentRunsClear),
    openDir: () => ipcRenderer.invoke(IPC.agentOpenToolsDir),
    customList: () => ipcRenderer.invoke(IPC.agentCustomList),
    importCustom: () => ipcRenderer.invoke(IPC.agentCustomImport),
    importCustomZip: () => ipcRenderer.invoke(IPC.agentCustomImportZip),
    trustCustom: (id: string, trusted: boolean) =>
      ipcRenderer.invoke(IPC.agentCustomTrust, id, trusted),
    deleteCustom: (id: string) => ipcRenderer.invoke(IPC.agentCustomDelete, id)
  },
  /** Skill 管理 */
  agentSkills: {
    list: () => ipcRenderer.invoke(IPC.agentSkillsList),
    import: () => ipcRenderer.invoke(IPC.agentSkillImport),
    importZip: () => ipcRenderer.invoke(IPC.agentSkillImportZip),
    remove: (id: string) => ipcRenderer.invoke(IPC.agentSkillDelete, id),
    openDir: () => ipcRenderer.invoke(IPC.agentSkillOpenDir)
  },
  /** MCP 服务器 */
  mcp: {
    list: () => ipcRenderer.invoke(IPC.mcpList),
    add: (cfg: Record<string, unknown>) => ipcRenderer.invoke(IPC.mcpAdd, cfg),
    remove: (id: string) => ipcRenderer.invoke(IPC.mcpRemove, id),
    test: (id: string) => ipcRenderer.invoke(IPC.mcpTest, id)
  },
  searchTest: (query: string) => ipcRenderer.invoke(IPC.searchTest, query),
  llmModels: () => ipcRenderer.invoke(IPC.llmModels),
  usageStats: () => ipcRenderer.invoke(IPC.usageStats),
  clearUsage: () => ipcRenderer.invoke(IPC.usageClear),
  update: {
    get: () => invoke(IPC.updateGet),
    check: () => invoke(IPC.updateCheck),
    download: () => invoke(IPC.updateDownload),
    install: () => invoke(IPC.updateInstall),
    openPage: () => invoke(IPC.updateOpenPage),
    onChanged: (cb: (s: unknown) => void) => on(IPC.updateChanged, cb)
  },
  logsTail: (opts?: { lines?: number; keyword?: string; onlyProblems?: boolean }) =>
    ipcRenderer.invoke(IPC.logsTail, opts),
  logsOpenDir: () => ipcRenderer.invoke(IPC.logsOpenDir),
  openRepo: () => ipcRenderer.invoke(IPC.appOpenRepo),
  /** Agent 审批 */
  agent: {
    approve: (id: string, allow: boolean) => ipcRenderer.send(IPC.agentApprove, id, allow)
  },
  /** 仅测试用：BWU_AGENT_TEST=1 启动时才由主进程注册 handler */
  agentTest: {
    list: () => ipcRenderer.invoke(IPC.agentTestList),
    call: (id: string, args: Record<string, unknown>) => ipcRenderer.invoke(IPC.agentTestCall, id, args),
    bubbleVisible: () => ipcRenderer.invoke(IPC.agentTestBubble),
    ballTop: (action: 'drop' | 'check') => ipcRenderer.invoke(IPC.agentTestBallTop, action),
    rec: (action: 'start' | 'stop') => ipcRenderer.invoke(IPC.agentTestRec, action),
    hotkey: (phase: 'down' | 'up') => ipcRenderer.invoke(IPC.agentTestHotkey, phase),
    progress: (p: { active: boolean; mode?: 'thinking' | 'working'; step?: number; total?: number }) =>
      ipcRenderer.invoke(IPC.agentTestProgress, p),
    run: (text: string, autoApprove?: boolean) => ipcRenderer.invoke(IPC.agentTestRun, text, autoApprove),
    importTool: (dir: string) => ipcRenderer.invoke(IPC.agentTestImportTool, dir),
    trustTool: (id: string, trusted: boolean) => ipcRenderer.invoke(IPC.agentTestTrustTool, id, trusted),
    importSkill: (dir: string) => ipcRenderer.invoke(IPC.agentTestImportSkill, dir),
    importToolZip: (path: string) => ipcRenderer.invoke(IPC.agentTestImportToolZip, path),
    importSkillZip: (path: string) => ipcRenderer.invoke(IPC.agentTestImportSkillZip, path),
    mcpTools: () => ipcRenderer.invoke(IPC.agentTestMcp),
    realtimePcm: (pcm: ArrayBuffer) => ipcRenderer.invoke(IPC.realtimeTestPcm, pcm),
    realtimeState: () => ipcRenderer.invoke(IPC.realtimeTestState)
  },
  realtime: {
    getState: () => invoke<RealtimeState>(IPC.realtimeGetState),
    toggle: (enabled?: boolean) => invoke<RealtimeState>(IPC.realtimeToggle, enabled),
    onState: (cb: (state: RealtimeState) => void) => on<RealtimeState>(IPC.realtimeState, cb)
  },
  bubble: {
    onUpdate: (cb: (u: BubbleUpdate) => void) => on<BubbleUpdate>(IPC.bubbleUpdate, cb),
    resize: (w: number, h: number) => ipcRenderer.send(IPC.bubbleResize, w, h),
    onMeasure: (cb: () => void) => on(IPC.bubbleMeasure, cb),
    close: () => ipcRenderer.send(IPC.bubbleClose),
    copyReply: (text: string): Promise<boolean> => ipcRenderer.invoke(IPC.bubbleCopyReply, text),
    pin: (pinned: boolean) => ipcRenderer.send(IPC.bubblePin, pinned),
    stop: () => ipcRenderer.send(IPC.bubbleStop),
    clearContext: () => ipcRenderer.send(IPC.contextClear),
    submit: (text: string) => ipcRenderer.send(IPC.bubbleSubmit, text),
    requestFocus: () => ipcRenderer.send(IPC.bubbleFocus),
    releaseFocus: () => ipcRenderer.send(IPC.bubbleBlur)
  },
  voice: {
    onTranscript: (cb: (t: { text: string; final: boolean }) => void) => on(IPC.voiceTranscript, cb)
  }
}

const role = process.argv.find((arg) => arg.startsWith('--bwu-role='))?.slice('--bwu-role='.length)
const testBridge = process.argv.includes('--bwu-test-bridge')
if (process.isMainFrame) {
  const { agentTest, ...normalApi } = api
  const themeSettings = { get: api.settings.get, onChanged: api.settings.onChanged }
  let scoped: Record<string, unknown> | undefined
  switch (role) {
    case 'settings': scoped = { ...normalApi, ball: { resetPosition: api.ball.resetPosition }, menu: undefined, bubble: undefined, agent: undefined }; break
    case 'ball': scoped = { settings: themeSettings, ball: api.ball }; break
    case 'bubble': scoped = { settings: { ...themeSettings, open: api.settings.open }, bubble: api.bubble, agent: api.agent, realtime: api.realtime }; break
    case 'menu': scoped = { settings: themeSettings, menu: api.menu }; break
  }
  if (scoped) contextBridge.exposeInMainWorld('bwu', testBridge ? { ...scoped, agentTest } : scoped)
}
