import { app } from 'electron'
import { IPC } from '../../shared/ipc'
import { realtimeController } from './index'

type RegisterHandle = <A extends unknown[], R>(
  channel: string,
  fn: (event: Electron.IpcMainInvokeEvent, ...args: A) => R
) => void

type RegisterOn = <A extends unknown[]>(
  channel: string,
  fn: (event: Electron.IpcMainEvent, ...args: A) => unknown
) => void

export function registerRealtimeIpc(handle: RegisterHandle, on: RegisterOn): void {
  handle(IPC.realtimeGetState, () => realtimeController.state)
  handle(IPC.realtimeToggle, (_e, enabled?: boolean) =>
    realtimeController.toggle(typeof enabled === 'boolean' ? enabled : undefined)
  )

  on(IPC.realtimePcm, (_e, data: ArrayBuffer) => {
    if (!(data instanceof ArrayBuffer) || !data.byteLength || data.byteLength > 16384 || data.byteLength % 2 !== 0) return
    realtimeController.handlePcm(Buffer.from(data))
  })

  on(IPC.realtimeError, (_e, message: string) => {
    realtimeController.onMicError(String(message ?? '未知错误'))
  })

  if (!app.isPackaged && process.env.BWU_AGENT_TEST === '1') {
    handle(IPC.realtimeTestState, () => realtimeController.state)
    handle(IPC.realtimeTestPcm, (_e, data: ArrayBuffer) => {
      if (data instanceof ArrayBuffer && data.byteLength > 0 && data.byteLength % 2 === 0) {
        realtimeController.handlePcm(Buffer.from(data))
      }
    })
  }
}
