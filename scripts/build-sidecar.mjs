import { mkdir, rm } from 'node:fs/promises'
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

const ALL_TARGETS = [
  { goos: 'darwin', goarch: 'arm64' },
  { goos: 'darwin', goarch: 'amd64' },
  { goos: 'linux', goarch: 'amd64' },
  { goos: 'linux', goarch: 'arm64' },
  { goos: 'windows', goarch: 'amd64' },
]

const buildAll = process.argv.includes('--all')

const targets = buildAll
  ? ALL_TARGETS
  : [
      {
        goos: process.env.GOOS || platformMap[process.platform] || process.platform,
        goarch: process.env.GOARCH || archMap[process.arch] || process.arch,
      },
    ]

if (buildAll) {
  await rm(binDir, { recursive: true, force: true })
}
await mkdir(binDir, { recursive: true })

for (const { goos, goarch } of targets) {
  const ext = goos === 'windows' ? '.exe' : ''
  const binaryName = `dsh-tailscale-sidecar-${goos}-${goarch}${ext}`
  const outputPath = resolve(binDir, binaryName)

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
}
