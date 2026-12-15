import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto'
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'

type Section = 'controllers' | 'devices' | 'listeners'
type State = Partial<Record<Section, unknown>>
const maxFileSize = 8 * 1024 * 1024
const aad = Buffer.from('dsh-tailscale/pairing-store/v1')

// Only paired-device and listener changes write this store. Synchronous atomic
// commits order approval, removal and shutdown without racing stale snapshots.
export class PairingStore {
  private state: State = {}
  private readonly directory: string
  private readonly file: string
  private readonly keyPath: string
  private key?: Buffer

  constructor(root: string) {
    this.directory = join(root, 'pairing')
    this.file = join(this.directory, 'trust.enc')
    this.keyPath = join(this.directory, 'local.key')
  }

  private check(stat: ReturnType<typeof fstatSync>) {
    if (
      process.platform !== 'win32' &&
      (stat.uid !== process.getuid?.() || (Number(stat.mode) & 0o077) !== 0)
    )
      throw new Error('Insecure pairing storage permissions')
  }

  private read(path: string) {
    let fd
    try {
      fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw err
    }
    try {
      const stat = fstatSync(fd)
      this.check(stat)
      if (!stat.isFile() || stat.size > maxFileSize) throw new Error('Invalid pairing file')
      return readFileSync(fd)
    } finally {
      closeSync(fd)
    }
  }

  load() {
    mkdirSync(this.directory, { recursive: true, mode: 0o700 })
    const info = lstatSync(this.directory)
    if (!info.isDirectory()) throw new Error('Invalid pairing directory')
    this.check(info)
    const encrypted = this.read(this.file)
    this.key = this.read(this.keyPath)
    if (!this.key && encrypted) throw new Error('Pairing storage key missing')
    if (this.key && this.key.length !== 32) throw new Error('Invalid pairing storage key')
    if (!encrypted) return
    // Never silently reset credentials after a read or authentication failure.
    const decipher = createDecipheriv('aes-256-gcm', this.key!, encrypted.subarray(0, 12))
    decipher.setAAD(aad)
    decipher.setAuthTag(encrypted.subarray(12, 28))
    const payload = Buffer.concat([decipher.update(encrypted.subarray(28)), decipher.final()])
    const decoded = JSON.parse(payload.toString())
    if (!decoded || decoded.version !== 1 || !decoded.state) throw new Error('Unknown pairing store format')
    this.state = decoded.state
  }

  get<T>(section: Section): T | undefined {
    return structuredClone(this.state[section]) as T | undefined
  }

  save(section: Section, value: unknown) {
    if (!this.key) {
      const key = randomBytes(32)
      writeFileSync(this.keyPath, key, { flag: 'wx', mode: 0o600, flush: true })
      this.key = key
    }
    const next = { ...this.state, [section]: structuredClone(value) }
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', this.key, iv)
    cipher.setAAD(aad)
    const data = Buffer.concat([cipher.update(JSON.stringify({ version: 1, state: next })), cipher.final()])
    if (data.length + 28 > maxFileSize) throw new Error('Pairing store is full')
    const tmp = this.file + '.' + randomUUID()
    try {
      writeFileSync(tmp, Buffer.concat([iv, cipher.getAuthTag(), data]), {
        flag: 'wx',
        mode: 0o600,
        flush: true,
      })
      renameSync(tmp, this.file)
    } catch (err) {
      try {
        unlinkSync(tmp)
      } catch {
        /* no temporary file */
      }
      throw err
    }
    this.state = next
  }
}
