import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import * as esbuild from 'esbuild'

const __dirname = dirname(fileURLToPath(import.meta.url))
const rootDir = resolve(__dirname, '..')
const pkg = JSON.parse(await readFile(resolve(rootDir, 'package.json'), 'utf8'))

await mkdir(resolve(rootDir, 'lib'), { recursive: true })

// 1. Build Node.js host half (ESM)
await esbuild.build({
  entryPoints: [resolve(rootDir, 'src/index.ts')],
  outfile: resolve(rootDir, 'lib/index.js'),
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  sourcemap: true,
  packages: 'external',
})

// 2. Build Browser client half wrapped for DSH window.__ModuleLoader__.load
const cssSource = await readFile(resolve(rootDir, 'src/client/styles.css'), 'utf8')
const clientResult = await esbuild.build({
  entryPoints: [resolve(rootDir, 'src/client/index.ts')],
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'browser',
  target: ['es2022'],
  jsx: 'automatic',
  sourcemap: 'inline',
  external: [
    'react',
    'react-dom',
    'react/jsx-runtime',
    '@deepseek-ai/cordis',
    '@deepseek-ai/dsh-client-connection',
    '@deepseek-ai/dsh-client-connection/client',
    '@deepseek-ai/dsh-client-locale',
    '@deepseek-ai/dsh-client-locale/client',
    '@deepseek-ai/dsh-client-ui-layout',
    '@deepseek-ai/dsh-client-ui-layout/client',
    '@deepseek-ai/dsh-client-ui-primitives',
    '@deepseek-ai/dsh-client-ui-primitives/client',
    '@deepseek-ai/dsh-client-ui-settings',
    '@deepseek-ai/dsh-client-ui-settings/client',
    '@deepseek-ai/dsh-client-ui-sidebar',
    '@deepseek-ai/dsh-client-ui-sidebar/client',
    '@deepseek-ai/dsh-client-ui-slots',
    '@deepseek-ai/dsh-client-ui-slots/client',
  ],
})

const bundledCjs = clientResult.outputFiles[0].text
const wrappedClient = [
  `window.__ModuleLoader__.load({`,
  `  id: ${JSON.stringify(pkg.name)},`,
  `  factory: (require) => {`,
  `    var module = { exports: {} };`,
  `    var exports = module.exports;`,
  bundledCjs,
  `    return module.exports;`,
  `  },`,
  `  meta: () => ({`,
  `    stylesheets: {`,
  `      "src/client/styles.css": {`,
  `        text: () => ${JSON.stringify(cssSource)}`,
  `      }`,
  `    }`,
  `  })`,
  `});`,
  ``,
].join('\n')

await writeFile(resolve(rootDir, 'lib/client.js'), wrappedClient, 'utf8')

// 3. Emit TypeScript declarations
execFileSync('pnpm', ['exec', 'tsc', '--emitDeclarationOnly'], {
  cwd: rootDir,
  stdio: 'inherit',
})

console.log('Built lib/index.js, lib/client.js, and lib/types/')
