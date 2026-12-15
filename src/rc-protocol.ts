import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  verify,
  type KeyObject,
} from 'node:crypto'

export const endpoint = '/tailscale-rc/v2'
export const requestLimit = 256 * 1024
export const responseLimit = 4 * 1024 * 1024
export const requestLifetime = 5 * 60_000
export const minPairingCodeLength = 8
export const maxPairingCodeLength = 128

/** Strips spaces and dashes so `4829-1735`, `4829 1735`, and `48291735` match identically. */
export function normalizePairingCode(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  return raw.replace(/[\s-]+/g, '')
}

export function isValidPairingCode(raw: unknown): boolean {
  const code = normalizePairingCode(raw)
  return code.length >= minPairingCodeLength && code.length <= maxPairingCodeLength
}

export function newIdentity() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  return { publicKey: publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'), privateKey }
}

export function restoreIdentity(encoded: string) {
  const privateKey = createPrivateKey({
    key: Buffer.from(encoded, 'base64url'),
    format: 'der',
    type: 'pkcs8',
  })
  if (privateKey.asymmetricKeyType !== 'ed25519') throw new Error('Invalid pairing key')
  const publicKey = createPublicKey(privateKey).export({ format: 'der', type: 'spki' }).toString('base64url')
  return { publicKey, privateKey }
}

export function encodeCall(key: KeyObject, data: Record<string, unknown>): string {
  const message = JSON.stringify({
    ...data,
    protocol: 'dsh-rc-v2',
    time: Date.now(),
    nonce: randomBytes(24).toString('base64url'),
  })
  const signature = sign(null, Buffer.from(message), key).toString('base64url')
  const body = JSON.stringify({ message, signature })
  if (Buffer.byteLength(body) > requestLimit) throw new Error('Remote request too large')
  return body
}

export function verifyCall(envelope: Record<string, unknown>, seen: Map<string, number>) {
  const { message, signature } = envelope
  if (typeof message !== 'string' || typeof signature !== 'string' || signature.length !== 86) return
  const args = JSON.parse(message) as Record<string, unknown>
  const { publicKey, time, nonce, protocol } = args
  const now = Date.now()
  if (
    protocol !== 'dsh-rc-v2' ||
    typeof publicKey !== 'string' ||
    publicKey.length !== 59 ||
    typeof time !== 'number' ||
    !Number.isSafeInteger(time) ||
    Math.abs(now - time) > 60_000 ||
    typeof nonce !== 'string' ||
    !/^[\w-]{32}$/.test(nonce)
  )
    return
  const key = createPublicKey({ key: Buffer.from(publicKey, 'base64url'), format: 'der', type: 'spki' })
  if (
    key.asymmetricKeyType !== 'ed25519' ||
    key.export({ format: 'der', type: 'spki' }).toString('base64url') !== publicKey ||
    !verify(null, Buffer.from(message), key, Buffer.from(signature, 'base64url'))
  )
    return
  for (const [id, until] of seen) if (until < now) seen.delete(id)
  const id = publicKey + nonce
  if (seen.size >= 4096 || seen.has(id)) return
  seen.set(id, time + 60_000)
  return { args, publicKey }
}
