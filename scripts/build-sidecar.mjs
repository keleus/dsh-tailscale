import { mkdir } from 'node:fs/promises'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'

const __dirname = dirname(fileURLToPath(import.meta.url))
const rootDir = resolve(__dirname, '..')
const sidecarDir = resolve(rootDir, 'sidecar')
const binDir = resolve(rootDir, 'bin')

const platformMap = {
  darwin: 'darwin',
  linux: 'linux',
  win32: 'windows',
}

const archMap = {
  arm64: 'arm64',
  x64: 'amd64',
}

const goos = process.env.GOOS || platformMap[process.platform] || process.platform
const goarch = process.env.GOARCH || archMap[process.arch] || process.arch
const ext = goos === 'windows' ? '.exe' : ''
const binaryName = `dsh-tailscale-sidecar-${goos}-${goarch}${ext}`
const outputPath = resolve(binDir, binaryName)

await mkdir(binDir, { recursive: true })

console.log(`Building Go tsnet sidecar -> ${outputPath} (${goos}/${goarch})`)
execFileSync('go', ['build', '-trimpath', '-ldflags=-s -w', '-o', outputPath, '.'], {
  cwd: sidecarDir,
  stdio: 'inherit',
  env: {
    ...process.env,
    GOOS: goos,
    GOARCH: goarch,
    CGO_ENABLED: '0',
  },
})

console.log(`Built ${binaryName}`)
