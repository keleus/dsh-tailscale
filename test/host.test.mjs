import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import vm from 'node:vm'
import { Context } from '@deepseek-ai/cordis'
import TailscaleService, {
  ConnectionsStore,
  RemoteControlClient,
  RemoteControlHost,
  SidecarManager,
  TAILSCALE_DNS_SETTINGS_URL,
  resolveDefaultBinaryPath,
} from '../lib/index.js'

test('SidecarManager launches compiled Go tsnet sidecar and handles status + shutdown cleanly', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'dsh-tailscale-test-'))
  const manager = new SidecarManager({
    hostname: 'dsh-unit-test',
    stateDir,
  })

  try {
    assert.equal(manager.isBinaryAvailable(), true, `Expected binary at ${resolveDefaultBinaryPath()}`)
    await manager.ensureStarted()
    assert.equal(manager.isProcessRunning(), true)

    const status = await manager.status()
    assert.equal(status.running, false)
    assert.equal(status.backendState, 'Stopped')
    assert.equal(status.hostname, 'dsh-unit-test')
    assert.deepEqual(status.peers, [])
    assert.deepEqual(status.tunnels, [])
  } finally {
    await manager.dispose()
    assert.equal(manager.isProcessRunning(), false)
    await rm(stateDir, { recursive: true, force: true })
  }
})

test('TailscaleService mounts in Cordis, registers /api/tailscale/* routes, and cleans up on dispose', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'dsh-tailscale-cordis-'))
  const routes = new Map()

  const ctx = new Context()
  // Provide minimal mock DSH `connection` and `webServer` services
  ctx.provide('connection')
  ctx.set('connection', {
    fetch: {
      register(route) {
        routes.set(route.path, route)
        return () => {
          routes.delete(route.path)
        }
      },
    },
  })
  ctx.provide('webServer')
  ctx.set('webServer', {
    getOrigin: () => 'http://127.0.0.1:3080',
  })

  const fork = ctx.plugin(TailscaleService, {
    hostname: 'dsh-cordis-test',
    stateDir,
    autoStart: false,
    autoExpose: false,
    preferHttps: true,
  })

  try {
    await fork.await()

    assert.ok(routes.has('/api/tailscale/status'))
    assert.ok(routes.has('/api/tailscale/login'))
    assert.ok(routes.has('/api/tailscale/logout'))
    assert.ok(routes.has('/api/tailscale/expose'))
    assert.ok(routes.has('/api/tailscale/connect'))
    assert.ok(routes.has('/api/tailscale/disconnect'))
    assert.ok(routes.has('/api/tailscale/ping'))
    assert.ok(routes.has('/api/tailscale/connections/save'))
    assert.ok(routes.has('/api/tailscale/connections/delete'))
    assert.ok(routes.has('/api/tailscale/connections/test'))
    assert.ok(routes.has('/api/tailscale/connections/open'))
    assert.ok(routes.has('/api/tailscale/open-url'))
    assert.ok(routes.has('/api/tailscale/rc/state'))
    assert.ok(routes.has('/api/tailscale/rc/incoming/decide'))
    assert.ok(routes.has('/api/tailscale/rc/grants/revoke'))
    assert.ok(routes.has('/api/tailscale/rc/devices/connect'))
    assert.ok(routes.has('/api/tailscale/rc/devices/refresh'))
    assert.ok(routes.has('/api/tailscale/rc/devices/disconnect'))
    assert.ok(routes.has('/api/tailscale/rc/devices/remove'))
    assert.ok(routes.has('/api/tailscale/rc/devices/session'))
    assert.ok(routes.has('/api/tailscale/rc/devices/session/create'))
    assert.ok(routes.has('/api/tailscale/rc/devices/session/prompt'))
    assert.ok(routes.has('/api/tailscale/rc/devices/session/cancel'))
    assert.ok(routes.has('/api/tailscale/rc/devices/approval/decide'))
    assert.ok(routes.has('/api/tailscale/rc/devices/question/answer'))

    // /api/tailscale/open-url rejects non-http(s) schemes
    const openUrlRoute = routes.get('/api/tailscale/open-url')
    const badSchemeRes = await openUrlRoute.fetch(
      new Request('http://127.0.0.1:3080/api/tailscale/open-url', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url: 'file:///etc/passwd' }),
      }),
    )
    assert.equal(badSchemeRes.status, 400)

    // Call GET /api/tailscale/status
    const statusRoute = routes.get('/api/tailscale/status')
    const statusRes = await statusRoute.fetch(new Request('http://127.0.0.1:3080/api/tailscale/status'))
    assert.equal(statusRes.status, 200)
    const statusJson = await statusRes.json()
    assert.equal(statusJson.ok, true)
    assert.equal(statusJson.data.localDshOrigin, 'http://127.0.0.1:3080')
    assert.equal(statusJson.data.binaryAvailable, true)
    assert.equal(statusJson.data.config.hostname, 'dsh-cordis-test')
    assert.equal(statusJson.data.httpsSetupUrl, TAILSCALE_DNS_SETTINGS_URL)
    assert.deepEqual(statusJson.data.savedConnections, [])

    // Direct LAN/P2P connection requires a pairing code
    const saveRoute = routes.get('/api/tailscale/connections/save')
    const missingCodeRes = await saveRoute.fetch(
      new Request('http://127.0.0.1:3080/api/tailscale/connections/save', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'Office LAN',
          mode: 'direct',
          targetUrl: '192.168.1.50:3080',
        }),
      }),
    )
    assert.equal(missingCodeRes.status, 400)

    // Spin up a local dummy LAN server to verify test + open routes
    const lanServer = createServer((_req, res) => {
      res.writeHead(200)
      res.end('ok')
    })
    await new Promise((r) => lanServer.listen(0, '127.0.0.1', r))
    const lanPort = lanServer.address().port

    try {
      // Save direct connection with pairing code
      const savedRes = await saveRoute.fetch(
        new Request('http://127.0.0.1:3080/api/tailscale/connections/save', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            name: 'Office LAN',
            mode: 'direct',
            targetUrl: `127.0.0.1:${lanPort}`,
            pairingCode: 'LAN-PAIR-8899',
          }),
        }),
      )
      assert.equal(savedRes.status, 200)
      const savedJson = await savedRes.json()
      assert.equal(savedJson.ok, true)
      const connId = savedJson.data.connection.id
      assert.equal(savedJson.data.connection.targetUrl, `http://127.0.0.1:${lanPort}`)
      assert.equal(savedJson.data.connection.pairingCode, 'LAN-PAIR-8899')
      assert.equal(savedJson.data.snapshot.savedConnections.length, 1)

      // Verify persistence across ConnectionsStore reload
      const reloadedStore = new ConnectionsStore(join(stateDir, 'connections.json'))
      await reloadedStore.load()
      assert.equal(reloadedStore.get(connId)?.pairingCode, 'LAN-PAIR-8899')

      // Test reachability probe
      const testRoute = routes.get('/api/tailscale/connections/test')
      const probeRes = await testRoute.fetch(
        new Request('http://127.0.0.1:3080/api/tailscale/connections/test', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: connId }),
        }),
      )
      assert.equal(probeRes.status, 200)
      const probeJson = await probeRes.json()
      assert.equal(probeJson.data.reachable, true)
      assert.equal(probeJson.data.status, 200)
      assert.equal(probeJson.data.isHttps, false)

      // Open saved direct connection -> attaches saved pairing code as ?token=
      const openRoute = routes.get('/api/tailscale/connections/open')
      const openRes = await openRoute.fetch(
        new Request('http://127.0.0.1:3080/api/tailscale/connections/open', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: connId }),
        }),
      )
      assert.equal(openRes.status, 200)
      const openJson = await openRes.json()
      assert.equal(openJson.data.launchUrl, `http://127.0.0.1:${lanPort}/?token=LAN-PAIR-8899`)
      assert.ok(openJson.data.connection.lastUsedAt)

      // Delete saved connection
      const delRoute = routes.get('/api/tailscale/connections/delete')
      const delRes = await delRoute.fetch(
        new Request('http://127.0.0.1:3080/api/tailscale/connections/delete', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: connId }),
        }),
      )
      assert.equal(delRes.status, 200)
      const delJson = await delRes.json()
      assert.equal(delJson.data.savedConnections.length, 0)
    } finally {
      await new Promise((r) => lanServer.close(r))
    }

    // Validation check on POST /api/tailscale/connect without targetUrl
    const connectRoute = routes.get('/api/tailscale/connect')
    const badRes = await connectRoute.fetch(
      new Request('http://127.0.0.1:3080/api/tailscale/connect', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      }),
    )
    assert.equal(badRes.status, 400)
    const badJson = await badRes.json()
    assert.equal(badJson.ok, false)
  } finally {
    await fork.dispose()
    assert.equal(routes.size, 0, 'All /api/tailscale/* routes must be unregistered on plugin dispose')
    await rm(stateDir, { recursive: true, force: true })
  }
})

test('RemoteControlHost + RemoteControlClient enforce authorization, sync project/session tree, and forward approvals', async () => {
  const hostDir = await mkdtemp(join(tmpdir(), 'dsh-rc-host-'))
  const clientDir = await mkdtemp(join(tmpdir(), 'dsh-rc-client-'))

  const sessions = [
    {
      sessionId: 'sess-proj-1',
      title: 'Tailscale 嵌入式 SDK 集成',
      cwd: '/Users/dev/git/dsh-tailscale',
      updatedAt: Date.parse('2026-12-15T10:00:00.000Z'),
      running: false,
      blank: false,
    },
    {
      sessionId: 'sess-orphan-1',
      title: '清理临时文件',
      updatedAt: Date.parse('2026-12-15T09:00:00.000Z'),
      running: false,
      blank: false,
    },
  ]
  const workspaceSessionIds = ['sess-proj-1']
  const eventsBySession = new Map([
    [
      'sess-proj-1',
      [
        {
          seq: 1,
          type: 'user',
          time: Date.parse('2026-12-15T10:00:01.000Z'),
          data: { role: 'user', content: '帮我检查构建状态' },
        },
        {
          seq: 2,
          type: 'assistant',
          time: Date.parse('2026-12-15T10:00:02.000Z'),
          data: { role: 'assistant', content: '正在执行 pnpm run build' },
        },
      ],
    ],
  ])
  const promptsReceived = []
  let cancelledSessionId = null

  // Real Cordis Context with mock DSH workspaceRegistry + sessionController
  const hostCtx = new Context()
  hostCtx.provide('workspaceRegistry')
  hostCtx.set('workspaceRegistry', {
    archivedSessionIds: [],
    list() {
      return [
        {
          id: 'ws-tailscale',
          title: 'dsh-tailscale',
          path: '/Users/dev/git/dsh-tailscale',
          sessionIds: [...workspaceSessionIds],
        },
      ]
    },
    get(id) {
      return id === 'ws-tailscale'
        ? {
            id: 'ws-tailscale',
            title: 'dsh-tailscale',
            path: '/Users/dev/git/dsh-tailscale',
            sessionIds: [...workspaceSessionIds],
          }
        : undefined
    },
  })
  hostCtx.provide('sessionController')
  hostCtx.set('sessionController', {
    async list() {
      return { items: [...sessions] }
    },
    async events({ sessionId }) {
      return { events: [...(eventsBySession.get(sessionId) ?? [])] }
    },
    async state({ sessionId }) {
      return { sessionId, status: 'idle', running: false }
    },
    async create({ workspaceId, cwd }) {
      const sid = `sess-new-${sessions.length + 1}`
      sessions.unshift({
        sessionId: sid,
        title: '新会话',
        cwd,
        updatedAt: Date.now(),
        running: false,
        blank: true,
      })
      if (workspaceId === 'ws-tailscale') {
        workspaceSessionIds.unshift(sid)
      }
      eventsBySession.set(sid, [])
      return { sessionId: sid }
    },
    async prompt({ sessionId, content }) {
      promptsReceived.push({ sessionId, content })
      const list = eventsBySession.get(sessionId) ?? []
      list.push({
        seq: list.length + 1,
        type: 'user',
        time: Date.now(),
        data: { role: 'user', content },
      })
      eventsBySession.set(sessionId, list)
      return { ok: true }
    },
    async cancel({ sessionId }) {
      cancelledSessionId = sessionId
      return { ok: true }
    },
  })

  const remoteHost = new RemoteControlHost({
    ctx: hostCtx,
    grantsFile: join(hostDir, 'remote-grants.json'),
    getLocalWebOrigin: () => null,
    getNodeHostname: () => 'dsh-mac-mini',
  })

  const remoteClient = new RemoteControlClient({
    filePath: join(clientDir, 'remote-devices.json'),
    sidecar: {
      connect: async () => {
        throw new Error('not used in direct mode test')
      },
      disconnect: async () => {},
    },
    getNodeHostname: () => 'dsh-macbook',
  })

  try {
    await remoteHost.start()
    await remoteClient.load()

    const origin = remoteHost.getOrigin()
    assert.ok(origin && origin.startsWith('http://127.0.0.1:'))

    // 1. Unauthenticated /tailscale-rc/tree must reject with 401
    const unauthRes = await fetch(`${origin}/tailscale-rc/tree`)
    assert.equal(unauthRes.status, 401)

    // 2. Controller requests remote control -> pending-approval with 6-digit verification code
    const pendingDevice = await remoteClient.connectDevice({
      name: 'Mac mini',
      mode: 'direct',
      targetUrl: origin,
    })
    assert.equal(pendingDevice.status, 'pending-approval')
    assert.match(pendingDevice.verificationCode ?? '', /^\d{3}-\d{3}$/)

    const incoming = remoteHost.getIncomingRequests()
    assert.equal(incoming.length, 1)
    assert.equal(incoming[0].verificationCode, pendingDevice.verificationCode)
    assert.equal(incoming[0].clientHost, 'dsh-macbook')

    // 3. Controlled host approves the request
    await remoteHost.decideIncomingRequest(incoming[0].requestId, true)
    assert.equal(remoteHost.getIncomingRequests().length, 0)
    assert.equal(remoteHost.getAuthorizedControllers().length, 1)

    // Wait for controller polling to pick up the one-time grantToken & tree
    const deadline = Date.now() + 8_000
    let connectedDevice = null
    while (Date.now() < deadline) {
      const dev = remoteClient.listDevices().find((d) => d.id === pendingDevice.id)
      if (dev?.status === 'connected' && dev.tree) {
        connectedDevice = dev
        break
      }
      await new Promise((r) => setTimeout(r, 150))
    }
    assert.ok(connectedDevice, 'Expected controller to transition to connected and load tree')
    assert.equal(connectedDevice.tree.projects.length, 2)
    assert.ok(connectedDevice.tree.projects.some((p) => p.isUnassigned && p.title === '无项目'))
    assert.ok(connectedDevice.tree.projects.some((p) => p.title === 'dsh-tailscale'))

    // 4. Read remote session detail, send prompt, create new session, cancel
    const detail1 = await remoteClient.getRemoteSession(connectedDevice.id, 'sess-proj-1')
    assert.equal(detail1.events.length, 2)

    await remoteClient.sendRemotePrompt(connectedDevice.id, 'sess-proj-1', '请运行单测')
    assert.equal(promptsReceived.length, 1)
    assert.deepEqual(promptsReceived[0].content, [{ type: 'text', text: '请运行单测' }])

    const created = await remoteClient.createRemoteSession(connectedDevice.id, 'ws-tailscale')
    assert.ok(created.sessionId.startsWith('sess-new-'))

    await remoteClient.cancelRemoteSession(connectedDevice.id, 'sess-proj-1')
    assert.equal(cancelledSessionId, 'sess-proj-1')

    // 5. Approval request waterfall forwarding via real Cordis waterfall:
    // Pass scoped agent as thisArg and base inner fallback returning 'unavailable'
    const approvalOutcomePromise = hostCtx.waterfall(
      { sessionId: 'sess-proj-1' },
      'approval/request',
      {
        toolName: 'bash',
        callId: 'call-99',
        reason: 'Run pnpm test',
        displayReason: '执行终端命令: pnpm test',
      },
      async () => 'unavailable',
    )

    // Controller sees the pending approval inside session detail
    const detailWithApproval = await remoteClient.getRemoteSession(connectedDevice.id, 'sess-proj-1')
    assert.equal(detailWithApproval.pendingApprovals.length, 1)
    const forwardedApproval = detailWithApproval.pendingApprovals[0]
    assert.equal(forwardedApproval.toolName, 'bash')
    assert.equal(forwardedApproval.displayReason, '执行终端命令: pnpm test')

    // Controller approves it -> resolves controlled host's waterfall!
    await remoteClient.decideRemoteApproval(connectedDevice.id, forwardedApproval.id, 'allowed-once')
    const outcome = await approvalOutcomePromise
    assert.equal(outcome, 'allowed-once')

    // 5b. Simulate plugin toggle / restart: brand-new RemoteControlClient reloads persisted
    // grantToken and auto-reconnects without requiring re-authorization!
    const restartedClient = new RemoteControlClient({
      filePath: join(clientDir, 'remote-devices.json'),
      sidecar: {
        connect: async () => {
          throw new Error('not used in direct mode test')
        },
        disconnect: async () => {},
      },
      getNodeHostname: () => 'dsh-macbook',
    })
    try {
      await restartedClient.load()
      await restartedClient.reconnectSavedDevices('direct')
      const restored = restartedClient.listDevices().find((d) => d.id === connectedDevice.id)
      assert.equal(restored?.status, 'connected')
      assert.equal(restored?.hasGrant, true)
      assert.equal(restored?.tree?.projects.length, 2)
    } finally {
      restartedClient.dispose()
    }

    // 6. Revoking grant on host immediately rejects controller requests
    const grantId = remoteHost.getAuthorizedControllers()[0].id
    assert.equal(await remoteHost.revokeGrant(grantId), true)
    await assert.rejects(() => remoteClient.refreshDeviceTree(connectedDevice.id), /revoked|401|expired/i)
    const afterRevoke = remoteClient.listDevices().find((d) => d.id === connectedDevice.id)
    assert.equal(afterRevoke?.status, 'disconnected')
    assert.equal(afterRevoke?.hasGrant, false)
  } finally {
    await remoteClient.dispose()
    await remoteHost.dispose()
    await rm(hostDir, { recursive: true, force: true })
    await rm(clientDir, { recursive: true, force: true })
  }
})

test('lib/client.js conforms to DSH window.__ModuleLoader__.load contract', async () => {
  const clientCode = await readFile(resolve('lib/client.js'), 'utf8')
  let loaded = null
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(registration) {
          loaded = registration
        },
      },
    },
  }

  vm.runInNewContext(clientCode, sandbox)
  assert.ok(loaded, 'Expected window.__ModuleLoader__.load to be called')
  assert.equal(loaded.id, 'dsh-tailscale')
  assert.equal(typeof loaded.factory, 'function')
  assert.equal(typeof loaded.meta, 'function')

  const meta = loaded.meta()
  assert.ok(meta.stylesheets['src/client/styles.css'], 'Expected bundled CSS stylesheet in meta')
  assert.ok(meta.stylesheets['src/client/styles.css'].text().includes('.dsh-ts-root'))
  assert.ok(meta.stylesheets['src/client/styles.css'].text().includes('.dsh-ts-sb-tree'))

  // Ensure client bundle only requires allowed browser externals
  const requiredSpecs = new Set()
  const exports = loaded.factory((spec) => {
    requiredSpecs.add(spec)
    if (spec === 'react') {
      return {
        Component: class Component {},
        useCallback: () => {},
        useEffect: () => {},
        useRef: (init) => ({ current: init }),
        useState: () => [],
        useSyncExternalStore: (_sub, getSnap) => getSnap(),
      }
    }
    if (spec === 'react/jsx-runtime') return { jsx: () => null, jsxs: () => null, Fragment: Symbol('Fragment') }
    return {}
  })
  assert.deepEqual([...requiredSpecs].sort(), ['react', 'react/jsx-runtime'])
  assert.deepEqual([...exports.inject], ['slots', 'locale'])
  assert.equal(typeof exports.apply, 'function')

  // Verify apply(ctx) registers all 4 DSH UI slots cleanly
  const registeredSlots = []
  exports.apply({
    locale: {
      bind: () => (k) => k,
      register: () => () => {},
    },
    effect: () => {},
    inject: () => {},
    slots: {
      inject: (_name, cb) => cb(),
      register: (metaObj) => {
        registeredSlots.push(`${metaObj.name}:${metaObj.id ?? metaObj.key}`)
        return () => {}
      },
    },
  })
  assert.deepEqual(registeredSlots.sort(), [
    'main:tailscale-remote',
    'settings.section:tailscale',
    'shell.overlay:tailscale-remote-auth',
    'sidebar.footer.action:tailscale-remote-devices',
  ])
})
