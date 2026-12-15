import {
  X509Certificate,
  createPrivateKey,
  generateKeyPairSync,
  randomBytes,
  sign,
} from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { BlockList, isIP } from 'node:net'
import { networkInterfaces } from 'node:os'
import { join } from 'node:path'

export const LAN_CERT_CN = 'dsh-tailscale-lan'

const privateNetworks = new BlockList()
privateNetworks.addSubnet('127.0.0.0', 8)
privateNetworks.addSubnet('10.0.0.0', 8)
privateNetworks.addSubnet('100.64.0.0', 10)
privateNetworks.addSubnet('172.16.0.0', 12)
privateNetworks.addSubnet('192.168.0.0', 16)
privateNetworks.addAddress('::1', 'ipv6')
privateNetworks.addSubnet('fc00::', 7, 'ipv6')

export function isPrivateLanAddress(host: string): boolean {
  const clean = host.replace(/^\[|\]$/g, '')
  const ver = isIP(clean)
  if (ver === 4) return privateNetworks.check(clean, 'ipv4')
  if (ver === 6) return privateNetworks.check(clean, 'ipv6')
  return false
}

const VIRTUAL_IFACE_RE = /^(lo|utun|tun|tap|tailscale|wg|docker|br-|veth|bridge|awdl|llw|anpi|vmnet|vboxnet|virbr)/i

function lanPreferenceScore(ifaceName: string, ip: string): number {
  let score = 0
  if (ip.startsWith('192.168.')) score += 40
  else if (ip.startsWith('10.')) score += 30
  else if (ip.startsWith('172.')) score += 25
  else if (ip.startsWith('100.')) score += 5
  if (/^(en0|en1|eth0|wlan0|wi-fi|ethernet)/i.test(ifaceName)) score += 20
  if (VIRTUAL_IFACE_RE.test(ifaceName)) score -= 50
  return score
}

/** Lists private non-loopback IPv4 addresses sorted by LAN preference, falling back to `127.0.0.1`. */
export function listLanIpv4Addresses(): string[] {
  const ifaces = networkInterfaces()
  const candidates: Array<{ ip: string; score: number }> = []
  const seen = new Set<string>()
  for (const [name, entries] of Object.entries(ifaces)) {
    for (const entry of entries ?? []) {
      if (entry.family !== 'IPv4' || entry.internal) continue
      if (!isPrivateLanAddress(entry.address) || seen.has(entry.address)) continue
      seen.add(entry.address)
      candidates.push({ ip: entry.address, score: lanPreferenceScore(name, entry.address) })
    }
  }
  candidates.sort((a, b) => b.score - a.score || a.ip.localeCompare(b.ip))
  return candidates.length > 0 ? candidates.map((c) => c.ip) : ['127.0.0.1']
}

export function detectPrimaryLanIpv4(): string {
  return listLanIpv4Addresses()[0] ?? '127.0.0.1'
}

/* ── Minimal ASN.1 DER encoder for pure-Node X.509 v3 self-signed certs ─── */

function derLen(len: number): Buffer {
  if (len < 0x80) return Buffer.from([len])
  const bytes: number[] = []
  let n = len
  while (n > 0) {
    bytes.unshift(n & 0xff)
    n >>= 8
  }
  return Buffer.from([0x80 | bytes.length, ...bytes])
}

function derTlv(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLen(content.length), content])
}

function derSeq(...items: Buffer[]): Buffer {
  return derTlv(0x30, Buffer.concat(items))
}

function derSet(...items: Buffer[]): Buffer {
  return derTlv(0x31, Buffer.concat(items))
}

function derExplicit(tagNum: number, inner: Buffer): Buffer {
  return derTlv(0xa0 | tagNum, inner)
}

function derInt(value: number | Buffer): Buffer {
  let buf: Buffer
  if (typeof value === 'number') {
    if (value === 0) {
      buf = Buffer.from([0])
    } else {
      const bytes: number[] = []
      let n = value
      while (n > 0) {
        bytes.unshift(n & 0xff)
        n >>= 8
      }
      buf = Buffer.from(bytes)
    }
  } else {
    buf = value
    while (buf.length > 1 && buf[0] === 0) buf = buf.subarray(1)
  }
  if ((buf[0] ?? 0) & 0x80) {
    buf = Buffer.concat([Buffer.from([0]), buf])
  }
  return derTlv(0x02, buf)
}

function derOid(oid: string): Buffer {
  const parts = oid.split('.').map(Number)
  const out: number[] = [(parts[0] ?? 0) * 40 + (parts[1] ?? 0)]
  for (let i = 2; i < parts.length; i++) {
    let v = parts[i] ?? 0
    if (v === 0) {
      out.push(0)
      continue
    }
    const enc: number[] = []
    while (v > 0) {
      enc.unshift((v & 0x7f) | (enc.length > 0 ? 0x80 : 0))
      v >>= 7
    }
    out.push(...enc)
  }
  return derTlv(0x06, Buffer.from(out))
}

function derBitString(bytes: Buffer, unusedBits = 0): Buffer {
  return derTlv(0x03, Buffer.concat([Buffer.from([unusedBits]), bytes]))
}

function derOctetString(bytes: Buffer): Buffer {
  return derTlv(0x04, bytes)
}

function derUtf8String(text: string): Buffer {
  return derTlv(0x0c, Buffer.from(text, 'utf8'))
}

function derBoolean(val: boolean): Buffer {
  return derTlv(0x01, Buffer.from([val ? 0xff : 0x00]))
}

function derUtcTime(date: Date): Buffer {
  const pad = (n: number) => String(n).padStart(2, '0')
  const yy = pad(date.getUTCFullYear() % 100)
  const mm = pad(date.getUTCMonth() + 1)
  const dd = pad(date.getUTCDate())
  const hh = pad(date.getUTCHours())
  const mi = pad(date.getUTCMinutes())
  const ss = pad(date.getUTCSeconds())
  return derTlv(0x17, Buffer.from(`${yy}${mm}${dd}${hh}${mi}${ss}Z`, 'ascii'))
}

function encodeIpBytes(ip: string): Buffer | null {
  const clean = ip.replace(/^\[|\]$/g, '')
  if (isIP(clean) === 4) {
    return Buffer.from(clean.split('.').map((octet) => Number(octet)))
  }
  if (isIP(clean) === 6) {
    // Expand IPv6 into 16 bytes
    const [left, right] = clean.split('::')
    const leftGroups = left ? left.split(':').filter(Boolean) : []
    const rightGroups = right ? right.split(':').filter(Boolean) : []
    const missing = 8 - leftGroups.length - rightGroups.length
    if (missing < 0) return null
    const full = [...leftGroups, ...Array<string>(missing).fill('0'), ...rightGroups]
    const out = Buffer.alloc(16)
    for (let i = 0; i < 8; i++) {
      out.writeUInt16BE(parseInt(full[i] ?? '0', 16), i * 2)
    }
    return out
  }
  return null
}

function derExtension(oid: string, critical: boolean, value: Buffer): Buffer {
  return critical
    ? derSeq(derOid(oid), derBoolean(true), derOctetString(value))
    : derSeq(derOid(oid), derOctetString(value))
}

function toPem(label: string, der: Buffer): string {
  const b64 = der.toString('base64')
  const lines = b64.match(/.{1,64}/g) ?? []
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`
}

export interface LanTlsIdentity {
  certPem: string
  keyPem: string
  fingerprint256: string
}

/**
 * Generates a pure-Node self-signed ECDSA P-256 X.509 v3 certificate valid for 10 years
 * covering all supplied LAN IP addresses (plus `127.0.0.1` and `::1`). Zero external CLI dependencies.
 */
export function generateSelfSignedLanCert(ips: string[]): LanTlsIdentity {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' }) as Buffer
  const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string

  const serial = randomBytes(16)
  serial[0] = (serial[0] ?? 1) & 0x7f
  if (serial[0] === 0) serial[0] = 1

  const sigAlg = derSeq(derOid('1.2.840.10045.4.3.2')) // ecdsa-with-SHA256
  const name = derSeq(derSet(derSeq(derOid('2.5.4.3'), derUtf8String(LAN_CERT_CN))))

  const now = Date.now()
  const notBefore = new Date(now - 60 * 60 * 1000)
  const notAfter = new Date(now + 10 * 365 * 24 * 60 * 60 * 1000)
  const validity = derSeq(derUtcTime(notBefore), derUtcTime(notAfter))

  const uniqueIps = [...new Set([...ips, '127.0.0.1', '::1'])]
  const sanEntries: Buffer[] = []
  for (const ip of uniqueIps) {
    const ipBuf = encodeIpBytes(ip)
    if (ipBuf) sanEntries.push(derTlv(0x87, ipBuf)) // [7] iPAddress
  }

  const extensions = derExplicit(
    3,
    derSeq(
      derExtension('2.5.29.19', true, derSeq(derBoolean(true))), // BasicConstraints CA:TRUE
      derExtension('2.5.29.15', true, derBitString(Buffer.from([0xa4]), 2)), // digitalSignature + keyEncipherment + keyCertSign
      derExtension('2.5.29.37', false, derSeq(derOid('1.3.6.1.5.5.7.3.1'))), // id-kp-serverAuth
      derExtension('2.5.29.17', false, derSeq(...sanEntries)), // SubjectAltName
    ),
  )

  const tbs = derSeq(
    derExplicit(0, derInt(2)), // v3
    derInt(serial),
    sigAlg,
    name,
    validity,
    name,
    spkiDer,
    extensions,
  )

  const signature = sign('sha256', tbs, privateKey)
  const certDer = derSeq(tbs, sigAlg, derBitString(signature))
  const certPem = toPem('CERTIFICATE', certDer)
  const x509 = new X509Certificate(certPem)

  return {
    certPem,
    keyPem,
    fingerprint256: x509.fingerprint256,
  }
}

/**
 * Loads or creates a persistent self-signed LAN TLS certificate in `<baseDir>/lan-tls/`.
 * Re-generates automatically if the certificate is missing, corrupt, near expiry, or missing `requiredIp`.
 */
export async function ensureLanTlsIdentity(baseDir: string, requiredIp: string): Promise<LanTlsIdentity> {
  const tlsDir = join(baseDir, 'lan-tls')
  const certPath = join(tlsDir, 'cert.pem')
  const keyPath = join(tlsDir, 'key.pem')

  try {
    const [certPem, keyPem] = await Promise.all([readFile(certPath, 'utf8'), readFile(keyPath, 'utf8')])
    const x509 = new X509Certificate(certPem)
    const expMs = Date.parse(x509.validTo)
    const coversIp = Boolean(x509.checkIP(requiredIp))
    // Verify the private key matches the certificate
    const keyMatches = x509.checkPrivateKey(createPrivateKey(keyPem))
    if (keyMatches && coversIp && Number.isFinite(expMs) && expMs - Date.now() > 30 * 24 * 60 * 60 * 1000) {
      return { certPem, keyPem, fingerprint256: x509.fingerprint256 }
    }
  } catch {
    // Missing or invalid — generate a fresh LAN certificate
  }

  const ips = [...new Set([requiredIp, ...listLanIpv4Addresses()])]
  const identity = generateSelfSignedLanCert(ips)
  await mkdir(tlsDir, { recursive: true, mode: 0o700 })
  const tmpCert = `${certPath}.${randomBytes(4).toString('hex')}.tmp`
  const tmpKey = `${keyPath}.${randomBytes(4).toString('hex')}.tmp`
  await writeFile(tmpCert, identity.certPem, { mode: 0o600 })
  await writeFile(tmpKey, identity.keyPem, { mode: 0o600 })
  await rename(tmpCert, certPath)
  await rename(tmpKey, keyPath)
  return identity
}
