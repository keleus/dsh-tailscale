import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  renameSync,
  statSync,
  unlinkSync,
} from 'node:fs'
import { createInterface } from 'node:readline'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type {
  ExposeParams,
  ExposeStatus,
  LoginParams,
  NodeStatus,
  PingResult,
  SidecarLogEntry,
} from './types.js'

interface SidecarRpcResponse {
  id?: string
  ok?: boolean
  result?: unknown
  error?: string
  event?: string
  data?: unknown
}

interface PendingRequest {
  resolve: (value: unknown) => void
  reject: (reason: Error) => void
  timer: NodeJS.Timeout
}

export interface SidecarManagerOptions {
  binaryPath?: string
  hostname: string
  stateDir: string
  maxLogs?: number
}

const MAX_DEFAULT_LOGS = 80

/** Resolve the default compiled Go sidecar binary path for the current OS/arch. */
export function resolveDefaultBinaryPath(explicitPath?: string): string {
  if (explicitPath && explicitPath.trim().length > 0) {
    return resolve(explicitPath)
  }
  const platformMap: Record<string, string> = {
    darwin: 'darwin',
    linux: 'linux',
    win32: 'windows',
  }
  const archMap: Record<string, string> = {
    arm64: 'arm64',
    x64: 'amd64',
  }
  const goos = platformMap[process.platform] ?? process.platform
  const goarch = archMap[process.arch] ?? process.arch
  const ext = goos === 'windows' ? '.exe' : ''
  const fileName = `dsh-tailscale-sidecar-${goos}-${goarch}${ext}`

  const here = dirname(fileURLToPath(import.meta.url))
  // Works from both lib/index.js and src/sidecar-manager.ts
  return resolve(here, '..', 'bin', fileName)
}

/**
 * Supervises the embedded Go `tsnet` sidecar process and speaks newline-delimited JSON-RPC
 * over stdin/stdout with zero external daemon or OS VPN dependencies.
 */
export class SidecarManager extends EventEmitter {
  private readonly binaryPath: string
  private readonly defaultHostname: string
  private readonly stateDir: string
  private readonly maxLogs: number

  private proc: ChildProcessWithoutNullStreams | null = null
  private startPromise: Promise<void> | null = null
  private readonly pending = new Map<string, PendingRequest>()
  private readonly logs: SidecarLogEntry[] = []
  private lastStatus: NodeStatus
  private disposed = false

  constructor(options: SidecarManagerOptions) {
    super()
    this.binaryPath = resolveDefaultBinaryPath(options.binaryPath)
    this.defaultHostname = options.hostname
    this.stateDir = options.stateDir
    this.maxLogs = options.maxLogs ?? MAX_DEFAULT_LOGS
    this.lastStatus = this.makeStoppedStatus()
  }

  getBinaryPath(): string {
    return this.binaryPath
  }

  isBinaryAvailable(): boolean {
    return existsSync(this.binaryPath)
  }

  isProcessRunning(): boolean {
    return this.proc !== null && this.proc.exitCode === null && !this.proc.killed
  }

  getCachedStatus(): NodeStatus {
    return this.lastStatus
  }

  getRecentLogs(): SidecarLogEntry[] {
    return [...this.logs]
  }

  private makeStoppedStatus(lastError?: string): NodeStatus {
    return {
      running: false,
      backendState: 'Stopped',
      hostname: this.defaultHostname,
      stateDir: this.stateDir,
      peers: [],
      expose: {
        active: false,
        httpsEnabled: false,
        pairingCodeRequired: false,
      },
      tunnels: [],
      ...(lastError ? { lastError } : {}),
    }
  }

  private pushLog(level: SidecarLogEntry['level'], message: string): void {
    const trimmed = message
      .replace(/https?:\/\/\S+|tskey-\S+/gi, '[redacted]')
      .trim()
      .slice(0, 500)
    if (!trimmed) return
    const entry: SidecarLogEntry = {
      timestamp: new Date().toISOString(),
      level,
      message: trimmed,
    }
    this.logs.push(entry)
    if (this.logs.length > this.maxLogs) {
      this.logs.splice(0, this.logs.length - this.maxLogs)
    }
    this.emit('log', entry)
  }

  async ensureStarted(): Promise<void> {
    if (this.disposed) {
      throw new Error('dsh-tailscale: sidecar manager has been disposed')
    }
    if (this.isProcessRunning()) return
    if (this.startPromise) return this.startPromise

    this.startPromise = this.spawnProcess().finally(() => {
      this.startPromise = null
    })
    return this.startPromise
  }

  /**
   * Ensures the sidecar binary has execute permissions before spawning.
   * pnpm v11's content-addressable store extracts non-`package.json#bin` files with mode 0644;
   * if the file is not hardlinked (`nlink === 1`), we chmod it in place; if hardlinked into a
   * shared store or on a read-only filesystem, we stage an executable copy under `<stateRoot>/bin`.
   */
  private resolveExecutableBinaryPath(): string {
    if (process.platform === 'win32') return this.binaryPath
    const srcStat = statSync(this.binaryPath)
    if ((srcStat.mode & 0o111) !== 0) return this.binaryPath

    if (srcStat.nlink === 1) {
      try {
        chmodSync(this.binaryPath, 0o755)
        return this.binaryPath
      } catch {
        // Fall back to private executable cache below (e.g. read-only node_modules)
      }
    }

    const cacheDir = join(dirname(this.stateDir), 'bin')
    const cachedPath = join(cacheDir, basename(this.binaryPath))
    try {
      const dstStat = statSync(cachedPath)
      if (
        dstStat.size === srcStat.size &&
        dstStat.mtimeMs >= srcStat.mtimeMs &&
        (dstStat.mode & 0o111) !== 0
      ) {
        return cachedPath
      }
    } catch {
      // Cache miss
    }

    mkdirSync(cacheDir, { recursive: true, mode: 0o700 })
    const tmpPath = `${cachedPath}.${randomUUID()}.tmp`
    try {
      copyFileSync(this.binaryPath, tmpPath)
      chmodSync(tmpPath, 0o755)
      renameSync(tmpPath, cachedPath)
    } catch (err) {
      try {
        unlinkSync(tmpPath)
      } catch {
        // ignore cleanup error
      }
      throw err
    }
    return cachedPath
  }

  private spawnProcess(): Promise<void> {
    if (!this.isBinaryAvailable()) {
      return Promise.reject(
        new Error(
          `dsh-tailscale sidecar binary not found at ${this.binaryPath}. Run "pnpm run build:sidecar" to compile it.`,
        ),
      )
    }

    let execPath: string
    try {
      execPath = this.resolveExecutableBinaryPath()
    } catch (err) {
      return Promise.reject(err instanceof Error ? err : new Error(String(err)))
    }

    return new Promise<void>((resolveReady, rejectReady) => {
      let settled = false
      const args = ['--hostname', this.defaultHostname, '--state-dir', this.stateDir]

      const child = spawn(execPath, args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
      this.proc = child

      const readyTimer = setTimeout(() => {
        if (!settled) {
          settled = true
          rejectReady(new Error('dsh-tailscale sidecar timed out waiting for ready event'))
        }
      }, 10_000)

      const stdoutRl = createInterface({ input: child.stdout })
      stdoutRl.on('line', (line) => {
        const trimmed = line.trim()
        if (!trimmed) return
        let msg: SidecarRpcResponse
        try {
          msg = JSON.parse(trimmed) as SidecarRpcResponse
        } catch {
          this.pushLog('warn', 'Malformed sidecar output')
          return
        }

        if (typeof msg.event === 'string') {
          if (msg.event === 'ready') {
            if (msg.data && typeof msg.data === 'object') {
              this.lastStatus = msg.data as NodeStatus
            }
            if (!settled) {
              settled = true
              clearTimeout(readyTimer)
              resolveReady()
            }
            this.emit('state', this.lastStatus)
            return
          }
          if (msg.event === 'state' && msg.data && typeof msg.data === 'object') {
            this.lastStatus = msg.data as NodeStatus
            this.emit('state', this.lastStatus)
            return
          }
          if (msg.event === 'log' && msg.data && typeof msg.data === 'object') {
            const logData = msg.data as { level?: string; message?: string }
            const level = logData.level === 'error' || logData.level === 'warn' ? logData.level : 'info'
            this.pushLog(level, logData.message ?? '')
          }
          return
        }

        if (typeof msg.id === 'string') {
          const pending = this.pending.get(msg.id)
          if (!pending) return
          this.pending.delete(msg.id)
          clearTimeout(pending.timer)
          if (msg.ok) {
            pending.resolve(msg.result)
          } else {
            pending.reject(new Error(msg.error ?? 'sidecar RPC failed'))
          }
        }
      })

      child.stdin.on('error', (error) => {
        if (this.proc === child) this.rejectAllPending(error)
      })
      const stderrRl = createInterface({ input: child.stderr })
      stderrRl.on('line', (line) => {
        this.pushLog('warn', line)
      })

      child.on('error', (err) => {
        clearTimeout(readyTimer)
        this.pushLog('error', `sidecar process error: ${err.message}`)
        if (this.proc === child) this.proc = null
        this.lastStatus = this.makeStoppedStatus(err.message)
        this.rejectAllPending(err)
        if (!settled) {
          settled = true
          rejectReady(err)
        }
        this.emit('state', this.lastStatus)
      })

      child.on('exit', (code, signal) => {
        clearTimeout(readyTimer)
        if (this.proc === child) this.proc = null
        const reason =
          code === 0
            ? 'sidecar exited cleanly'
            : `sidecar exited (code=${String(code)}, signal=${String(signal)})`
        if (!this.disposed && code !== 0) {
          this.pushLog('warn', reason)
        }
        this.lastStatus = this.makeStoppedStatus(!this.disposed && code !== 0 ? reason : undefined)
        this.rejectAllPending(new Error(reason))
        if (!settled) {
          settled = true
          rejectReady(new Error(reason))
        }
        this.emit('state', this.lastStatus)
      })
    })
  }

  private rejectAllPending(err: Error): void {
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer)
      entry.reject(err)
      this.pending.delete(id)
    }
  }

  async call<T>(method: string, params?: unknown, timeoutMs = 20_000, signal?: AbortSignal): Promise<T> {
    await this.ensureStarted()
    const proc = this.proc
    if (!proc || !proc.stdin.writable) {
      throw new Error('dsh-tailscale sidecar stdin is not writable')
    }

    signal?.throwIfAborted()
    const id = randomUUID()
    const payload = JSON.stringify(params === undefined ? { id, method } : { id, method, params })

    if (Buffer.byteLength(payload) > 950_000) throw new Error('RPC request too large')
    const abort = () => {
      const entry = this.pending.get(id)
      if (!entry) return
      this.pending.delete(id)
      clearTimeout(entry.timer)
      if (method === 'remoteCall' && proc.stdin.writable) {
        proc.stdin.write(JSON.stringify({ method: 'cancel', id: randomUUID(), params: id }) + '\n')
      }
      entry.reject(new Error('RPC cancelled or timed out'))
    }
    return new Promise<T>((resolveCall, rejectCall) => {
      const timer = setTimeout(abort, timeoutMs)
      signal?.addEventListener('abort', abort, { once: true })
      this.pending.set(id, {
        resolve: (value) => resolveCall(value as T),
        reject: rejectCall,
        timer,
      })

      proc.stdin.write(`${payload}\n`, (writeErr) => {
        if (writeErr) {
          const entry = this.pending.get(id)
          if (entry) {
            clearTimeout(entry.timer)
            this.pending.delete(id)
            entry.reject(writeErr)
          }
        }
      })
    }).finally(() => signal?.removeEventListener('abort', abort))
  }

  async status(): Promise<NodeStatus> {
    if (!this.isProcessRunning()) {
      return this.lastStatus
    }
    const status = await this.call<NodeStatus>('status', undefined, 5_000)
    this.lastStatus = status
    return status
  }

  async login(params: LoginParams): Promise<NodeStatus> {
    const status = await this.call<NodeStatus>('login', params, 20_000)
    this.lastStatus = status
    return status
  }

  async logout(): Promise<NodeStatus> {
    if (!this.isProcessRunning()) {
      return this.lastStatus
    }
    const status = await this.call<NodeStatus>('logout', undefined, 10_000)
    this.lastStatus = status
    return status
  }

  async expose(params: ExposeParams): Promise<ExposeStatus> {
    const res = await this.call<ExposeStatus>('expose', params, 15_000)
    await this.refreshStatusQuietly()
    return res
  }

  async unexpose(): Promise<ExposeStatus> {
    if (!this.isProcessRunning()) {
      return { active: false, httpsEnabled: false, pairingCodeRequired: false }
    }
    const res = await this.call<ExposeStatus>('unexpose', undefined, 10_000)
    await this.refreshStatusQuietly()
    return res
  }

  async ping(target: string): Promise<PingResult> {
    return this.call<PingResult>('ping', { target }, 12_000)
  }

  private async refreshStatusQuietly(): Promise<void> {
    try {
      if (this.isProcessRunning()) {
        this.lastStatus = await this.call<NodeStatus>('status', undefined, 5_000)
      }
    } catch {
      // Ignore refresh failure after state-changing RPC
    }
  }

  async dispose(): Promise<void> {
    const proc = this.proc
    const shutdown = proc ? this.call('shutdown', undefined, 2_000) : null
    this.disposed = true
    if (!proc) return
    try {
      await shutdown
    } catch {
      // Ignore shutdown RPC error if process is already exiting
    }

    if (proc.exitCode === null && !proc.killed) {
      proc.kill('SIGTERM')
      await new Promise<void>((resolveKill) => {
        const killTimer = setTimeout(() => {
          if (proc.exitCode === null) {
            proc.kill('SIGKILL')
          }
          resolveKill()
        }, 1_500)
        proc.once('exit', () => {
          clearTimeout(killTimer)
          resolveKill()
        })
      })
    }

    this.proc = null
    this.rejectAllPending(new Error('dsh-tailscale sidecar disposed'))
  }
}
