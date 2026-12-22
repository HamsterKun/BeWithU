import { existsSync } from 'node:fs'
import { join } from 'node:path'

export function initSherpa(workerDir: string): any {
  const candidates = [
    join(process.resourcesPath || '', 'sherpa'),
    join(workerDir, '..', '..', 'node_modules', 'sherpa-onnx-win-x64'),
    join(workerDir, '..', '..', 'node_modules', '.pnpm')
  ]
  for (const dir of candidates) {
    if (dir && existsSync(dir)) process.env.PATH = `${dir};${process.env.PATH || ''}`
  }
  return require('sherpa-onnx-node')
}
