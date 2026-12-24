import cp from 'node:child_process'
import { EventEmitter } from 'node:events'
import { syncBuiltinESMExports } from 'node:module'
import type { ChildProcess, SpawnOptions } from 'node:child_process'

export function setPlatform(platform: string): () => void {
  const desc = Object.getOwnPropertyDescriptor(process, 'platform')!
  Object.defineProperty(process, 'platform', { ...desc, value: platform })
  return () => Object.defineProperty(process, 'platform', desc)
}

export function patchBuiltin<T extends object>(mod: T, key: keyof T, value: unknown): () => void {
  const original = mod[key]
  ;(mod as Record<string, unknown>)[key as string] = value
  syncBuiltinESMExports()
  let restored = false
  return () => {
    if (restored) return
    restored = true
    ;(mod as Record<string, unknown>)[key as string] = original
    syncBuiltinESMExports()
  }
}

export function withEnv(patch: Record<string, string | undefined>, body: () => void): void {
  const saved: Record<string, string | undefined> = {}
  for (const key of Object.keys(patch)) saved[key] = process.env[key]
  try {
    for (const [key, value] of Object.entries(patch)) {
      if (value == null) delete process.env[key]
      else process.env[key] = value
    }
    body()
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value == null) delete process.env[key]
      else process.env[key] = value
    }
  }
}

export async function withEnvAsync(
  patch: Record<string, string | undefined>,
  body: () => Promise<void>
): Promise<void> {
  const saved: Record<string, string | undefined> = {}
  for (const key of Object.keys(patch)) saved[key] = process.env[key]
  try {
    for (const [key, value] of Object.entries(patch)) {
      if (value == null) delete process.env[key]
      else process.env[key] = value
    }
    await body()
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value == null) delete process.env[key]
      else process.env[key] = value
    }
  }
}

export type SpawnHandler = (
  bin: string,
  args: readonly string[],
  options: SpawnOptions
) => ChildProcess

export function useSpawn(handler: SpawnHandler): () => void {
  return patchBuiltin(cp, 'spawn', ((bin: string, args: readonly string[], options?: SpawnOptions) =>
    handler(String(bin), args ?? [], options ?? {})) as unknown as typeof cp.spawn)
}

export class FakeChild extends EventEmitter {
  stdout: EventEmitter | null = new EventEmitter()
  stderr: EventEmitter | null = new EventEmitter()
  stdin: (EventEmitter & { write: (data: string) => boolean; end: () => void; writable: boolean }) | null =
    Object.assign(new EventEmitter(), { write: () => true, end: () => {}, writable: true })
  exitCode: number | null = null
  signalCode: string | null = null
  killed: string[] = []
  onKill?: (signal: string) => void

  kill(signal = 'SIGTERM'): boolean {
    this.killed.push(signal)
    if (this.onKill) this.onKill(signal)
    return true
  }

  asChild(): ChildProcess {
    return this as unknown as ChildProcess
  }
}
