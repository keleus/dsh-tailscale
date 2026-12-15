import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import type {
  ConnectionMode,
  ConnectionTestResult,
  SaveConnectionInput,
  SavedConnection,
} from './types.js'

interface ConnectionsFileData {
  version: 1
  connections: SavedConnection[]
}

/** Normalize a user-provided target URL (auto-adding https:// for .ts.net and http:// for LAN/IP when scheme is omitted). */
export function normalizeTargetUrl(raw: string, mode: ConnectionMode): string {
  let trimmed = raw.trim()
  if (!trimmed) {
    throw new Error('targetUrl is required')
  }
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    const looksLikeTailnet = /\.ts\.net(?:[:/]|$)/i.test(trimmed)
    const defaultScheme = mode === 'tsnet' || looksLikeTailnet ? 'https://' : 'http://'
    trimmed = `${defaultScheme}${trimmed}`
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error(`Invalid target URL: ${raw}`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Target URL must use http:// or https:// (received ${parsed.protocol})`)
  }
  if (!parsed.hostname) {
    throw new Error(`Target URL has no hostname: ${raw}`)
  }
  // Remove trailing slash on bare origins for clean display & joining
  if (parsed.pathname === '/' && !parsed.search && !parsed.hash) {
    return parsed.origin
  }
  return parsed.toString()
}

/** Build a browser-ready launch URL attaching the saved pairing code as `?token=` when not already present. */
export function buildLaunchUrl(baseUrl: string, pairingCode?: string): string {
  const code = pairingCode?.trim()
  if (!code) return baseUrl
  const url = new URL(baseUrl)
  if (!url.searchParams.has('token') && !url.searchParams.has('pairingCode')) {
    url.searchParams.set('token', code)
  }
  return url.toString()
}

/**
 * Persists user-defined remote DSH connections (LAN / existing P2P direct or embedded tsnet)
 * along with their pairing codes in a strict `0600` JSON file under `$DSH_HOME/tailscale/`.
 */
export class ConnectionsStore {
  private readonly filePath: string
  private connections: SavedConnection[] = []

  constructor(filePath: string) {
    this.filePath = filePath
  }

  async load(): Promise<void> {
    try {
      const raw = await readFile(this.filePath, 'utf8')
      const parsed = JSON.parse(raw) as Partial<ConnectionsFileData>
      if (Array.isArray(parsed.connections)) {
        this.connections = parsed.connections.filter(
          (item): item is SavedConnection =>
            Boolean(item) &&
            typeof item.id === 'string' &&
            typeof item.name === 'string' &&
            (item.mode === 'direct' || item.mode === 'tsnet') &&
            typeof item.targetUrl === 'string' &&
            typeof item.pairingCode === 'string',
        )
      }
    } catch {
      this.connections = []
    }
  }

  private async persist(): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true, mode: 0o700 })
    const payload: ConnectionsFileData = {
      version: 1,
      connections: this.connections,
    }
    const tmpPath = `${this.filePath}.${randomUUID()}.tmp`
    await writeFile(tmpPath, JSON.stringify(payload, null, 2), {
      encoding: 'utf8',
      mode: 0o600,
    })
    await rename(tmpPath, this.filePath)
  }

  list(): SavedConnection[] {
    return this.connections.map((c) => ({ ...c }))
  }

  get(id: string): SavedConnection | undefined {
    const found = this.connections.find((c) => c.id === id)
    return found ? { ...found } : undefined
  }

  async save(input: SaveConnectionInput): Promise<SavedConnection> {
    const mode: ConnectionMode = input.mode === 'tsnet' ? 'tsnet' : 'direct'
    const name = input.name.trim()
    if (!name) {
      throw new Error('Connection name is required')
    }

    const targetUrl = normalizeTargetUrl(input.targetUrl, mode)
    const pairingCode = (input.pairingCode ?? '').trim()
    if (mode === 'direct' && !pairingCode) {
      throw new Error('Pairing code is required for LAN / existing-P2P direct connections')
    }

    const now = new Date().toISOString()
    const existingIdx = input.id
      ? this.connections.findIndex((c) => c.id === input.id)
      : -1

    let saved: SavedConnection
    if (existingIdx >= 0) {
      const prev = this.connections[existingIdx]!
      saved = {
        ...prev,
        name,
        mode,
        targetUrl,
        pairingCode,
        localPort:
          typeof input.localPort === 'number' && input.localPort >= 0 && input.localPort <= 65535
            ? input.localPort
            : undefined,
        insecureSkipVerify: Boolean(input.insecureSkipVerify),
        updatedAt: now,
      }
      this.connections[existingIdx] = saved
    } else {
      saved = {
        id: `conn-${randomUUID().slice(0, 8)}`,
        name,
        mode,
        targetUrl,
        pairingCode,
        localPort:
          typeof input.localPort === 'number' && input.localPort >= 0 && input.localPort <= 65535
            ? input.localPort
            : undefined,
        insecureSkipVerify: Boolean(input.insecureSkipVerify),
        createdAt: now,
        updatedAt: now,
      }
      this.connections.unshift(saved)
    }

    await this.persist()
    return { ...saved }
  }

  async touchLastUsed(id: string): Promise<SavedConnection | undefined> {
    const item = this.connections.find((c) => c.id === id)
    if (!item) return undefined
    item.lastUsedAt = new Date().toISOString()
    await this.persist()
    return { ...item }
  }

  async remove(id: string): Promise<boolean> {
    const before = this.connections.length
    this.connections = this.connections.filter((c) => c.id !== id)
    if (this.connections.length === before) return false
    await this.persist()
    return true
  }
}

/** Reachability probe for a direct LAN / existing-P2P target URL. */
export async function probeDirectConnection(
  targetUrl: string,
  pairingCode?: string,
  timeoutMs = 5_000,
): Promise<ConnectionTestResult> {
  const normalized = normalizeTargetUrl(targetUrl, 'direct')
  const isHttps = normalized.startsWith('https://')
  const started = performance.now()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)

  try {
    const headers: Record<string, string> = {}
    if (pairingCode?.trim()) {
      headers['X-DSH-Pairing-Code'] = pairingCode.trim()
    }
    const response = await fetch(normalized, {
      method: 'HEAD',
      redirect: 'manual',
      headers,
      signal: controller.signal,
    })
    const latencyMs = Math.round((performance.now() - started) * 10) / 10
    return {
      reachable: true,
      status: response.status,
      isHttps,
      latencyMs,
    }
  } catch (err) {
    const latencyMs = Math.round((performance.now() - started) * 10) / 10
    return {
      reachable: false,
      isHttps,
      latencyMs,
      error: err instanceof Error ? err.message : String(err),
    }
  } finally {
    clearTimeout(timer)
  }
}
