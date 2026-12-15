import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { request as httpsRequest } from 'node:https'
import { BlockList, isIP } from 'node:net'
import { dirname } from 'node:path'
import { isPrivateLanAddress } from './lan-tls.js'
import type { ConnectionMode, ConnectionTestResult, SaveConnectionInput, SavedConnection } from './types.js'

const tailscaleCgnat = new BlockList()
tailscaleCgnat.addSubnet('100.64.0.0', 10)
tailscaleCgnat.addSubnet('fd7a:115c:a1e0::', 48, 'ipv6')

/**
 * Returns true when `raw` points to a Tailscale MagicDNS (`*.ts.net`) host or Tailscale IP
 * on its default port (no custom `:port`), meaning it should be dialed via embedded `tsnet`
 * instead of relying on OS-level Tailscale / system MagicDNS.
 */
export function isTailnetPeerOrigin(raw: string): boolean {
  const value = raw.trim()
  if (!value || value.length > 1024 || /[?#@\\]/.test(value)) return false
  try {
    const u = new URL(value.includes('://') ? value : 'https://' + value)
    if (u.port || u.pathname !== '/' || u.username || u.password) return false
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false
    const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase()
    if (host.endsWith('.ts.net') && host.length > '.ts.net'.length) return true
    const ipVer = isIP(host)
    if (ipVer === 4 || ipVer === 6) {
      return tailscaleCgnat.check(host, ipVer === 6 ? 'ipv6' : 'ipv4')
    }
    return false
  } catch {
    return false
  }
}

interface ConnectionsFileData {
  version: 1
  connections: SavedConnection[]
}

// Accept only bare origins. A tsnet HTTP target is always checked by the sidecar.
export function normalizeTargetUrl(raw: string, mode: ConnectionMode): string {
  const value = raw.trim()
  if (!value || value.length > 1024 || /[?#@\\]/.test(value)) throw new Error('Expected a device origin')
  const u = new URL(value.includes('://') ? value : 'https://' + value)
  if (
    u.pathname !== '/' ||
    u.username ||
    u.password ||
    (u.protocol !== 'https:' && !(mode === 'tsnet' && u.protocol === 'http:')) ||
    (mode === 'tsnet' && u.port)
  )
    throw new Error('Expected HTTPS origin or a verified tsnet peer')
  return u.origin
}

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
      if (!Array.isArray(parsed.connections)) return
      this.connections = parsed.connections.flatMap((c) => {
        if (
          !c ||
          typeof c.name !== 'string' ||
          typeof c.id !== 'string' ||
          !['direct', 'tsnet'].includes(c.mode)
        )
          return []
        try {
          // Retain legacy address book entries but never reuse their secrets or HTTP transport.
          const targetUrl = normalizeTargetUrl(
            c.mode === 'direct' ? c.targetUrl.replace(/^http:/i, 'https:') : c.targetUrl,
            c.mode,
          )
          return [
            {
              id: c.id,
              name: c.name,
              mode: c.mode,
              targetUrl,
              createdAt: c.createdAt,
              updatedAt: c.updatedAt,
            },
          ]
        } catch {
          return []
        }
      })
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return
      throw err
    }
    await this.persist()
  }

  async importAddresses(entries: SaveConnectionInput[]) {
    const before = this.connections.length
    for (const c of entries) {
      if (!c || !['direct', 'tsnet'].includes(c.mode) || typeof c.targetUrl !== 'string') continue
      try {
        const targetUrl = normalizeTargetUrl(
          c.mode === 'direct' ? c.targetUrl.replace(/^http:/i, 'https:') : c.targetUrl,
          c.mode,
        )
        if (this.connections.some((x) => x.mode === c.mode && x.targetUrl === targetUrl)) continue
        const now = new Date().toISOString()
        this.connections.push({
          id: randomUUID(),
          name: typeof c.name === 'string' ? c.name : new URL(targetUrl).hostname,
          mode: c.mode,
          targetUrl,
          createdAt: now,
          updatedAt: now,
        })
      } catch {
        continue
      }
    }
    if (before !== this.connections.length) await this.persist()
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
    let mode: ConnectionMode = input.mode === 'tsnet' ? 'tsnet' : 'direct'
    if (mode === 'direct' && isTailnetPeerOrigin(input.targetUrl)) {
      mode = 'tsnet'
    }
    const name = input.name.trim()
    if (!name) {
      throw new Error('Connection name is required')
    }

    const targetUrl = normalizeTargetUrl(input.targetUrl, mode)
    const now = new Date().toISOString()
    const existingIdx = input.id ? this.connections.findIndex((c) => c.id === input.id) : -1

    const prev = this.connections[existingIdx]
    const saved: SavedConnection = {
      id: prev?.id ?? randomUUID(),
      name,
      mode,
      targetUrl,
      createdAt: prev?.createdAt ?? now,
      updatedAt: now,
    }
    if (prev) this.connections[existingIdx] = saved
    else this.connections.unshift(saved)

    await this.persist()
    return { ...saved }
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
  timeoutMs = 5_000,
): Promise<ConnectionTestResult> {
  const normalized = normalizeTargetUrl(targetUrl, 'direct')
  const isHttps = normalized.startsWith('https://')
  const u = new URL(normalized)
  const ip = u.hostname.replace(/^\[|\]$/g, '')
  const started = performance.now()

  if (isHttps && isPrivateLanAddress(ip)) {
    return new Promise<ConnectionTestResult>((resolveProbe) => {
      const req = httpsRequest(
        {
          hostname: ip,
          port: u.port ? Number(u.port) : 443,
          path: '/',
          method: 'HEAD',
          headers: { host: u.host },
          rejectUnauthorized: false,
          timeout: timeoutMs,
        },
        (res) => {
          res.resume()
          const latencyMs = Math.round((performance.now() - started) * 10) / 10
          resolveProbe({ reachable: true, status: res.statusCode, isHttps, latencyMs })
        },
      )
      req.on('timeout', () => {
        req.destroy(new Error('Connection timed out'))
      })
      req.on('error', (err) => {
        const latencyMs = Math.round((performance.now() - started) * 10) / 10
        resolveProbe({ reachable: false, isHttps, latencyMs, error: err.message })
      })
      req.end()
    })
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)

  try {
    const response = await fetch(normalized, {
      method: 'HEAD',
      redirect: 'manual',
      credentials: 'omit',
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
