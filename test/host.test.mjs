import test from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto'
import { chmod, copyFile, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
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
    assert.ok(routes.has('/api/tailscale/outbound'))
    assert.ok(!routes.has('/api/tailscale/connect'))
    assert.ok(!routes.has('/api/tailscale/disconnect'))
    assert.ok(routes.has('/api/tailscale/ping'))
    assert.ok(routes.has('/api/tailscale/connections/save'))
    assert.ok(routes.has('/api/tailscale/connections/delete'))
    assert.ok(routes.has('/api/tailscale/connections/test'))
    assert.ok(!routes.has('/api/tailscale/connections/open'))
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

    const post = (path, body) =>
      routes.get('/api/tailscale/' + path).fetch(
        new Request('http://localhost/', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }),
      )
    const address = { name: 'LAN', mode: 'direct', targetUrl: '192.168.1.50:3080' }
    for (const extra of [
      { targetUrl: 'http://192.168.1.50:3080' },
      { targetUrl: 'https://localhost/?token=bad' },
      { pairingCode: 'secret' },
      { insecureSkipVerify: true },
    ]) {
      assert.equal((await post('connections/save', { ...address, ...extra })).status, 400)
    }
    const saved = await (await post('connections/save', address)).json()
    assert.equal(saved.data.connection.targetUrl, 'https://192.168.1.50:3080')
    assert.doesNotMatch(JSON.stringify(saved), /pairingCode"|serverPairingCode|secret/)
    const store = new ConnectionsStore(join(stateDir, 'connections.json'))
    await store.load()
    assert.equal(store.list().length, 1)
    assert.equal((await post('expose', { enabled: true, targetUrl: 'http://127.0.0.1:3080' })).status, 400)
    assert.equal((await post('expose', {})).status, 400)
    assert.equal((await post('connections/delete', { id: saved.data.connection.id })).status, 200)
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
          seq: 0,
          type: 'request/context',
          time: Date.parse('2026-12-15T10:00:00.500Z'),
          data: { systemPrompt: 'huge-internal-context' },
        },
        {
          seq: 1,
          type: 'user/message',
          surfaceOp: 'replace',
          time: Date.parse('2026-12-15T10:00:00.800Z'),
          data: { id: 'cp-1', content: [{ type: 'text', text: 'compacted' }], source: { kind: 'compact-checkpoint' } },
        },
        {
          seq: 2,
          type: 'user/message',
          surfaceOp: 'append',
          time: Date.parse('2026-12-15T10:00:01.000Z'),
          data: {
            id: 'u-1',
            content: [{ type: 'text', text: '帮我检查构建状态' }],
            source: { kind: 'user' },
          },
        },
        {
          seq: 3,
          type: 'assistant/message',
          surfaceOp: 'append',
          time: Date.parse('2026-12-15T10:00:02.000Z'),
          data: {
            message: {
              id: 'a-1',
              content: [
                { type: 'reasoning', text: '先运行构建命令检查' },
                { type: 'text', text: '正在执行 pnpm run build' },
                { type: 'tool-call', id: 'call-1', name: 'bash', arguments: '{"cmd":"pnpm run build"}' },
              ],
            },
          },
        },
        {
          seq: 4,
          type: 'tool/call',
          time: Date.parse('2026-12-15T10:00:02.200Z'),
          data: { callId: 'call-1', name: 'bash', arguments: '{"cmd":"pnpm run build"}' },
        },
        {
          seq: 5,
          type: 'tool/result',
          surfaceOp: 'append',
          time: Date.parse('2026-12-15T10:00:03.000Z'),
          data: {
            message: {
              content: [{ type: 'text', text: 'Build succeeded' }],
              isError: false,
              source: { callId: 'call-1' },
            },
          },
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
    async events(req) {
      // Enforce real DSH SessionPageRequest contract: `{ address: { kind: 'session', sessionId } }`
      assert.equal(req?.address?.kind, 'session', 'sessionController.events must receive address.kind === "session"')
      const sessionId = req.address.sessionId
      const raw = [...(eventsBySession.get(sessionId) ?? [])]
      return {
        cursor: raw.length > 0 ? raw[raw.length - 1].seq : -1,
        hasMore: false,
        records: raw.map((event) => ({ type: 'event', event })),
      }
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
        type: 'user/message',
        surfaceOp: 'append',
        time: Date.now(),
        data: { id: `u-${list.length + 1}`, content, source: { kind: 'user' } },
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

  await remoteHost.start()
  const bridge = mockBridge(remoteHost)
  const remoteClient = new RemoteControlClient({
    sidecar: bridge,
    getNodeHostname: () => 'dsh-macbook',
    retryDelaysMs: [60],
  })
  try {
    const origin = 'https://controlled.test'
    const unauthRes = await fetch(remoteHost.getOrigin() + '/tailscale-rc/v2')
    assert.equal(unauthRes.status, 401)
    // 2. Controller requests remote control -> pending-approval with 6-digit verification code
    const pendingDevice = await remoteClient.connectDevice({
      name: 'Mac mini',
      mode: 'tsnet',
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

    // Wait for signed polling to confirm pairing and fetch the tree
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
    assert.deepEqual(
      detail1.events.map((e) => e.type),
      ['user/message', 'assistant/message', 'tool/call', 'tool/result'],
    )
    assert.equal(detail1.events[0].seq, 2)
    assert.equal(detail1.events[3].seq, 5)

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

    const question = hostCtx.waterfall(
      { sessionId: 'sess-proj-1' },
      'user-questions/request',
      { questions: [{ question: 'Continue?' }] },
      async () => undefined,
    )
    const q = (await remoteClient.getRemoteSession(connectedDevice.id, 'sess-proj-1')).pendingQuestions[0]
    await remoteClient.answerRemoteQuestion(connectedDevice.id, q.id, { 0: 'Yes' })
    assert.deepEqual(await question, { answers: { 0: 'Yes' } })

    await assert.rejects(
      remoteClient.connectDevice({ id: connectedDevice.id, mode: 'tsnet', targetUrl: 'https://other.test' }),
      /changed/,
    )
    bridge.offline = true
    await assert.rejects(remoteClient.refreshDeviceTree(connectedDevice.id))
    assert.equal(remoteClient.listDevices()[0].reconnecting, true)
    bridge.offline = false
    await waitFor(() => remoteClient.listDevices()[0].status === 'connected')
    assert.equal((await bridge.post(bridge.last)).status, 401, 'signed replay must fail')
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

async function waitFor(check) {
  for (let i = 0; i < 80; i++) {
    if (check()) return
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  assert.fail('timed out')
}

function mockBridge(host, code = '') {
  const key = host.enableBridge(code)
  return {
    offline: false,
    async post(body, peer = 'node-controller') {
      const r = await fetch(host.getOrigin() + '/tailscale-rc/v2', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          connection: 'close',
          'x-dsh-bridge': key,
          'x-dsh-peer': peer,
        },
        body,
      })
      return { peerId: 'node-controlled', status: r.status, body: await r.json() }
    },
    async call(method, params) {
      assert.equal(method, 'remoteCall')
      if (this.offline) throw new Error('offline')
      this.last = params.body
      if (JSON.parse(params.body).message.includes('grantId')) assert.equal(params.peerId, 'node-controlled')
      return this.post(params.body)
    },
  }
}

function signer() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  return (args) => {
    const message = JSON.stringify({
      protocol: 'dsh-rc-v2',
      nonce: randomUUID().replaceAll('-', ''),
      time: Date.now(),
      publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
      ...args,
    })
    return JSON.stringify({
      message,
      signature: sign(null, Buffer.from(message), privateKey).toString('base64url'),
    })
  }
}

test('Only the pairing key on the verified node can use the grant', async (t) => {
  const h = new RemoteControlHost({ ctx: new Context(), getNodeHostname: () => 'host' })
  await h.start()
  t.after(() => h.dispose())
  const code = 'unit-test-pairing-code'
  const b = mockBridge(h, code)
  const a = signer(),
    other = signer()
  assert.equal((await b.post(a({ action: 'pair' }))).status, 401)
  assert.equal((await b.post(a({ action: 'pair', code, time: 0 }))).status, 401)
  const pending = await b.post(a({ action: 'pair', code }))
  assert.equal(pending.status, 200)
  const { requestId } = pending.body.data
  await h.decideIncomingRequest(requestId, true)
  const poll = { action: 'poll', requestId }
  assert.equal((await b.post(other(poll))).status, 401)
  assert.equal((await b.post(a(poll), 'wrong-node')).status, 401)
  const { grantId, epoch } = (await b.post(a(poll))).body.data
  const op = { action: 'tree', grantId, epoch }
  assert.equal((await b.post(other(op))).status, 401)
  assert.equal((await b.post(a(op), 'wrong-node')).status, 401)
  assert.equal((await b.post(a(op).replace('tree', 'create'))).status, 401)
  assert.equal((await b.post(a(op))).status, 200)
  assert.equal((await b.post(a({ action: 'unpair', grantId, epoch }))).status, 200)
  assert.equal((await b.post(a(op))).status, 401)
  assert.equal((await b.post(a(poll))).status, 401)
  for (let i = 0; i < 3; i++) await b.post(a({ action: 'pair', code }))
  assert.equal((await b.post(a({ action: 'pair', code }))).status, 429)
  h.disableBridge()
  assert.equal((await b.post(a({ action: 'pair', code }))).status, 401)
})

test('Disconnect retains a pairing until explicit removal', async (t) => {
  const h = new RemoteControlHost({ ctx: new Context(), getNodeHostname: () => 'host' })
  await h.start()
  const b = mockBridge(h)
  const c = new RemoteControlClient({ sidecar: b, getNodeHostname: () => 'controller', retryDelaysMs: [50] })
  t.after(async () => {
    c.dispose()
    await h.dispose()
  })
  const first = await c.connectDevice({ mode: 'tsnet', targetUrl: 'https://controlled.test' })
  await c.disconnectDevice(first.id)
  assert.equal(h.getIncomingRequests().length, 0)
  const d = await c.connectDevice({ mode: 'tsnet', targetUrl: 'https://controlled.test' })
  await h.decideIncomingRequest(d.requestId, true)
  await waitFor(() => c.listDevices()[0].status === 'connected')
  await c.disconnectDevice(d.id)
  assert.equal(h.getAuthorizedControllers().length, 1)
  await assert.rejects(c.getRemoteSession(d.id, 'session'), /disconnected/)
  assert.equal(c.listDevices()[0].hasGrant, true)
  assert.equal(c.listDevices()[0].tree, undefined)
  assert.equal((await c.refreshDeviceTree(d.id)).status, 'connected')
  await c.removeDevice(d.id)
  assert.equal(h.getAuthorizedControllers().length, 0)
  assert.equal(c.listDevices().length, 0)
})

test('Manual stop overrides automatic exposure and legacy secrets are retired', async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), 'dsh-security-'))
  t.after(() => rm(stateDir, { recursive: true, force: true }))
  const ctx = new Context()
  const svc = new TailscaleService(ctx, { stateDir, autoExpose: true })
  await svc.remoteHost.start()
  t.after(() => svc.remoteHost.dispose())
  const state = { backendState: 'Running', peers: [], tunnels: [], expose: { active: false } }
  let starts = 0
  svc.sidecar.status = async () => state
  svc.sidecar.expose = async () => {
    starts++
    return { active: true }
  }
  svc.sidecar.unexpose = async () => {
    svc.sidecar.emit('state', state)
    return state.expose
  }
  await svc.unexpose()
  await svc.lifecycle
  assert.equal(starts, 0)
  assert.equal(JSON.parse(await readFile(join(stateDir, 'settings.json'))).autoExpose, false)
  assert.equal(svc.effectiveAutoExpose(), false)
  await writeFile(
    join(stateDir, 'remote-grants.json'),
    JSON.stringify({ version: 1, grants: [{ token: 'old-secret' }] }),
  )
  await writeFile(
    join(stateDir, 'remote-devices.json'),
    JSON.stringify({
      version: 1,
      devices: [
        {
          mode: 'direct',
          name: 'LAN',
          targetUrl: 'http://192.168.1.10:8443',
          grantToken: 'old-secret',
          pairingCode: 'old-code',
        },
      ],
    }),
  )
  await svc.retireLegacyCredentials()
  const addresses = await readFile(join(stateDir, 'connections.json'), 'utf8')
  assert.doesNotMatch(addresses, /old-secret|old-code/)
  assert.equal(JSON.parse(addresses).connections[0].targetUrl, 'https://192.168.1.10:8443')
  assert.doesNotMatch(await readFile(join(stateDir, 'remote-grants.json'), 'utf8'), /old-secret/)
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
  assert.ok(meta.stylesheets['src/client/styles.css'].text().includes('.dsh-ts-unified-list'))
  assert.ok(meta.stylesheets['src/client/styles.css'].text().includes('.dsh-ts-input-card'))
  assert.ok(meta.stylesheets['src/client/styles.css'].text().includes('.dsh-ts-overlay-card'))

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
    if (spec === 'react/jsx-runtime')
      return { jsx: () => null, jsxs: () => null, Fragment: Symbol('Fragment') }
    return {}
  })
  assert.deepEqual([...requiredSpecs].sort(), [
    '@deepseek-ai/dsh-client-ui-primitives/client',
    'react',
    'react-dom',
    'react/jsx-runtime',
  ])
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

test('LAN uses validated TLS and an independent pairing code', async (t) => {
  const tls = await import('node:tls')
  const { execFileSync } = await import('node:child_process')
  const { createServer } = await import('node:net')
  if (!tls.setDefaultCACertificates) return t.skip('needs Node TLS test trust store support')
  try {
    execFileSync('openssl', ['version'])
  } catch {
    return t.skip('needs openssl for a temporary certificate')
  }
  const dir = await mkdtemp(join(tmpdir(), 'dsh-tls-test-'))
  const keyFile = join(dir, 'test.key')
  const certFile = join(dir, 'test.crt')
  const config = join(dir, 'test.cnf')
  const defaults = tls.getCACertificates()
  const forks = new Map()
  const mount = async (name, config = {}) => {
    const ctx = new Context()
    ctx.provide('connection')
    ctx.set('connection', { fetch: { register: () => () => {} } })
    const fork = ctx.plugin(TailscaleService, { stateDir: join(dir, name), ...config })
    forks.set(name, fork)
    await fork.await()
    return ctx.get('tailscale')
  }
  const unload = async () => {
    for (const fork of forks.values()) await fork.dispose()
    forks.clear()
  }
  t.after(async () => {
    await unload()
    tls.setDefaultCACertificates(defaults)
    await rm(dir, { recursive: true, force: true })
  })
  await writeFile(
    config,
    '[req]\nprompt=no\ndistinguished_name=name\nx509_extensions=ext\n[name]\nCN=localhost\n[ext]\nsubjectAltName=IP:127.0.0.1\n',
  )
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-config',
      config,
      '-keyout',
      keyFile,
      '-out',
      certFile,
    ],
    { stdio: 'ignore' },
  )
  const socket = createServer()
  await new Promise((resolve) => socket.listen(0, '127.0.0.1', resolve))
  const origin = 'https://127.0.0.1:' + socket.address().port
  await new Promise((resolve) => socket.close(resolve))
  const pairingCode = randomUUID()
  const target = { mode: 'direct', targetUrl: origin, pairingCode }
  const hostConfig = { directOrigin: origin, directCertFile: certFile, directKeyFile: keyFile }
  const host = await mount('host', hostConfig)
  const h = host.remoteHost
  const c = (await mount('client')).remoteClient
  await host.directListener(true, pairingCode)
  await assert.rejects(c.connectDevice({ ...target, targetUrl: origin.replace('https:', 'http:') }), /HTTPS/)
  await assert.rejects(c.connectDevice(target), /fetch failed/)
  tls.setDefaultCACertificates([...defaults, await readFile(certFile, 'utf8')])
  await assert.rejects(c.connectDevice({ ...target, pairingCode: randomUUID() }), /rejected/)
  assert.equal(h.getIncomingRequests().length, 0)
  const d = await c.connectDevice(target)
  assert.equal(h.getIncomingRequests()[0].peerId, 'direct:127.0.0.1')
  await h.decideIncomingRequest(d.requestId, true)
  await waitFor(() => c.listDevices()[0].status === 'connected')
  assert.ok(!JSON.stringify(c.listDevices()).includes(pairingCode))
  await host.directListener(false, '')
  assert.equal(h.getAuthorizedControllers().length, 1)
  await host.directListener(true, randomUUID())
  assert.equal((await c.connectDevice({ mode: 'direct', targetUrl: origin })).status, 'connected')
  assert.equal(h.getIncomingRequests().length, 0)
  await unload()
  const restored = await mount('host', hostConfig)
  assert.equal(restored.remoteHost.directActive, true)
  const client = (await mount('client')).remoteClient
  await waitFor(() => client.listDevices()[0]?.status === 'connected')
  assert.equal(client.listDevices()[0].id, d.id)
  assert.equal(restored.remoteHost.getIncomingRequests().length, 0)
  await client.removeDevice(d.id)
  assert.equal(restored.remoteHost.getAuthorizedControllers().length, 0)
  await restored.directListener(false, '')
  await unload()
  const stopped = await mount('host', hostConfig)
  assert.equal(stopped.remoteHost.directActive, false)
  assert.equal(stopped.remoteHost.getAuthorizedControllers().length, 0)
  assert.deepEqual((await mount('client')).remoteClient.listDevices(), [])
})

test('Only pending requests expire, approvals remain valid until revoked', async (t) => {
  const h = new RemoteControlHost({ ctx: new Context(), getNodeHostname: () => 'host' })
  await h.start()
  t.after(() => h.dispose())
  const bridge = mockBridge(h)
  const key = signer()
  const post = async (action) => bridge.post(key(action))
  const pair = async () => (await post({ action: 'pair' })).body.data.requestId
  const old = await pair()
  h.pendingAuth.get(old).expiresAt = new Date(0).toISOString()
  await assert.rejects(h.decideIncomingRequest(old, true), /expired/)
  const rejected = await pair()
  await h.decideIncomingRequest(rejected, false)
  assert.equal((await post({ action: 'poll', requestId: rejected })).body.data.status, 'rejected')
  assert.equal(h.getAuthorizedControllers().length, 0)
  const id = await pair()
  await h.decideIncomingRequest(id, true)
  const grantId = h.getAuthorizedControllers()[0].id
  h.grants.get(grantId).createdAt = new Date(0).toISOString()
  h.pendingAuth.clear()
  const { epoch } = (await post({ action: 'poll', requestId: id })).body.data
  assert.equal((await post({ action: 'tree', grantId, epoch })).status, 200)
  assert.equal(h.getAuthorizedControllers()[0].expiresAt, undefined)
})

test('Pairing survives approval during shutdown, both restarts, transient failures and pause. Revocation persists', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-trust-'))
  const hostDir = join(root, 'host')
  const clientDir = join(root, 'client')
  let h, c, b
  const restartHost = async () => {
    await h?.dispose()
    h = new TailscaleService(new Context(), { stateDir: hostDir }).remoteHost
    await h.start()
    b = mockBridge(h)
  }
  const restartClient = () => {
    c?.dispose()
    const svc = new TailscaleService(new Context(), { stateDir: clientDir })
    svc.tsnetRunning = true
    svc.sidecar.call = (...args) => b.call(...args)
    c = svc.remoteClient
    c.load()
  }
  t.after(async () => {
    c?.dispose()
    await h?.dispose()
    await rm(root, { recursive: true, force: true })
  })
  await restartHost()
  restartClient()
  const target = { mode: 'tsnet', targetUrl: 'https://controlled.test' }
  const { id, requestId } = await c.connectDevice(target)
  await h.decideIncomingRequest(requestId, true)
  const original = h.getAuthorizedControllers()[0]
  c.dispose()
  await restartHost()
  restartClient()
  await waitFor(() => c.listDevices()[0]?.status === 'connected')
  assert.equal(c.listDevices()[0].id, id)
  assert.equal(h.getAuthorizedControllers()[0].clientId, original.clientId)
  assert.equal(h.getIncomingRequests().length, 0)
  const previous = b.last
  for (const dir of [hostDir, clientDir]) {
    const path = join(dir, 'pairing', 'trust.enc')
    const key = join(dir, 'pairing', 'local.key')
    const data = await readFile(path)
    assert.equal(data.includes(original.id), false)
    assert.equal(data.includes('controlled.test'), false)
    assert.equal(data.includes('privateKey'), false)
    if (process.platform !== 'win32') {
      assert.equal((await stat(path)).mode & 0o077, 0)
      assert.equal((await stat(key)).mode & 0o077, 0)
    }
  }
  await restartHost()
  assert.equal((await b.post(previous)).status, 409)
  assert.equal((await c.refreshDeviceTree(id)).status, 'connected')
  const post = b.post
  b.post = async () => ({ peerId: 'node-controlled', status: 401, body: { ok: false } })
  await assert.rejects(c.refreshDeviceTree(id), /401/)
  assert.equal(c.listDevices()[0].hasGrant, true)
  b.post = post
  restartClient()
  await waitFor(() => c.listDevices()[0]?.status === 'connected')
  await c.disconnectDevice(id)
  b.last = undefined
  restartClient()
  assert.equal(c.listDevices()[0].status, 'disconnected')
  assert.equal(c.listDevices()[0].hasGrant, true)
  assert.equal(b.last, undefined)
  assert.equal((await c.connectDevice(target)).status, 'connected')
  assert.equal(h.getIncomingRequests().length, 0)
  await h.revokeGrant(original.id)
  await restartHost()
  assert.deepEqual(h.getAuthorizedControllers(), [])
  await assert.rejects(c.refreshDeviceTree(id), /revoked/)
  restartClient()
  assert.deepEqual(c.listDevices(), [])
})

test('A protected listener resumes with its previous pairing code until explicitly stopped', async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), 'dsh-resume-'))
  const state = { backendState: 'Running', peers: [], expose: { active: false } }
  const code = randomUUID()
  let svc,
    starts = 0
  const restart = async () => {
    await svc?.remoteHost.dispose()
    svc = new TailscaleService(new Context(), { stateDir })
    await svc.loadPreferences()
    await svc.remoteHost.start()
    svc.sidecar.status = async () => state
    svc.sidecar.expose = async (opts) => {
      assert.equal(opts.pairingCodeRequired, true)
      assert.equal(opts.preferHttps, true)
      starts++
    }
    svc.sidecar.unexpose = async () => state.expose
    svc.sidecar.emit('state', state)
    await svc.lifecycle
  }
  t.after(async () => {
    await svc?.remoteHost.dispose()
    await rm(stateDir, { recursive: true, force: true })
  })
  await restart()
  assert.equal(starts, 0)
  await svc.expose({ pairingCode: code })
  assert.equal(starts, 1)
  await restart()
  assert.equal(starts, 2)
  assert.equal(svc.remoteHost.pairingCode, code)
  assert.ok(!(await readFile(join(stateDir, 'settings.json'))).includes(code))
  await svc.unexpose()
  await restart()
  assert.equal(starts, 2)
  const path = join(stateDir, 'pairing', 'trust.enc')
  const data = await readFile(path)
  data[data.length - 1] ^= 1
  await writeFile(path, data)
  assert.throws(() => new TailscaleService(new Context(), { stateDir }))
  assert.deepEqual(await readFile(path), data)
})

test('Heartbeat tolerates a single transient blip before disconnecting and reconnects immediately on peer online', async (t) => {
  const host = new RemoteControlHost({ ctx: new Context(), getNodeHostname: () => 'host' })
  await host.start()
  const bridge = mockBridge(host)
  let dropCalls = 0
  let alwaysDrop = false
  const sidecar = {
    call: async (...args) => {
      if (alwaysDrop || dropCalls > 0) {
        if (dropCalls > 0) dropCalls--
        throw new Error('transient network blip')
      }
      return bridge.call(...args)
    },
  }
  const client = new RemoteControlClient({
    sidecar,
    getNodeHostname: () => 'ctrl',
    isTsnetRunning: () => true,
    healthCheckIntervalMs: 80,
    retryDelaysMs: [80, 5000],
    missedChecksBeforeDisconnect: 2,
  })
  t.after(async () => {
    client.dispose()
    await host.dispose()
  })

  const { id, requestId } = await client.connectDevice({ mode: 'tsnet', targetUrl: 'https://controlled.test' })
  await host.decideIncomingRequest(requestId, true)
  await waitFor(() => client.listDevices()[0]?.status === 'connected')
  const syncedBefore = client.listDevices()[0].lastSyncedAt

  // 1. Single transient blip during background heartbeat -> remains connected with tree preserved!
  dropCalls = 1
  await new Promise((r) => setTimeout(r, 110))
  assert.equal(client.listDevices()[0].status, 'connected')
  assert.ok(client.listDevices()[0].tree)
  await waitFor(() => client.listDevices()[0].lastSyncedAt !== syncedBefore)
  assert.equal(client.listDevices()[0].status, 'connected')

  // 2. Sustained outage (2 consecutive failures) -> transitions to disconnected + reconnecting
  alwaysDrop = true
  await waitFor(() => client.listDevices()[0]?.status === 'disconnected' && client.listDevices()[0]?.reconnecting)

  // 3. Peer comes back online -> notifyPeersOnline wakes immediately without waiting for long backoff!
  alwaysDrop = false
  client.notifyPeersOnline(['node-controlled'])
  await waitFor(() => client.listDevices()[0]?.status === 'connected')
  assert.equal(client.listDevices()[0].reconnecting, undefined)
})

test('tailnetOutbound switch gates embedded tsnet dialing and auto-routes .ts.net addresses to tsnet', async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), 'dsh-outbound-'))
  const host = new RemoteControlHost({ ctx: new Context(), getNodeHostname: () => 'host' })
  await host.start()
  const bridge = mockBridge(host)

  const svc = new TailscaleService(new Context(), { stateDir })
  await svc.loadPreferences()
  await svc.remoteHost.start()
  svc.tsnetRunning = true
  svc.sidecar.call = (...args) => bridge.call(...args)

  t.after(async () => {
    svc.remoteClient.dispose()
    await svc.remoteHost.dispose()
    await host.dispose()
    await rm(stateDir, { recursive: true, force: true })
  })

  // 1. Saving a .ts.net address under direct mode automatically switches it to tsnet;
  //    a custom-port CGNAT HTTPS listener stays direct.
  const autoSaved = await svc.saveConnection({
    name: 'Mac mini Tailnet',
    mode: 'direct',
    targetUrl: 'https://mac-mini.tail9c0b88.ts.net',
  })
  assert.equal(autoSaved.connection.mode, 'tsnet')

  const customPortSaved = await svc.saveConnection({
    name: 'Custom LAN HTTPS',
    mode: 'direct',
    targetUrl: 'https://100.64.0.10:8443',
  })
  assert.equal(customPortSaved.connection.mode, 'direct')

  // 2. Default tailnetOutbound is true -> direct mode with .ts.net auto-routes via embedded tsnet
  assert.equal(svc.effectiveTailnetOutbound(), true)
  const pending = await svc.remoteClient.connectDevice({
    name: 'Mac mini',
    mode: 'direct',
    targetUrl: 'https://mac-mini.tail9c0b88.ts.net',
  })
  assert.equal(pending.mode, 'tsnet')
  await host.decideIncomingRequest(pending.requestId, true)
  await waitFor(() => svc.remoteClient.listDevices()[0]?.status === 'connected')

  // 3. Disabling tailnetOutbound suspends tsnet connections (keeping pairing) and blocks new dials
  await svc.setTailnetOutbound(false)
  assert.equal(svc.effectiveTailnetOutbound(), false)
  assert.equal(svc.remoteClient.listDevices()[0]?.status, 'disconnected')
  assert.equal(svc.remoteClient.listDevices()[0]?.hasGrant, true)
  await assert.rejects(
    svc.remoteClient.connectDevice({ mode: 'tsnet', targetUrl: 'https://other.tail9c0b88.ts.net' }),
    /outbound is disabled/i,
  )

  // 4. Persists across preference reload
  const svc2 = new TailscaleService(new Context(), { stateDir })
  await svc2.loadPreferences()
  assert.equal(svc2.effectiveTailnetOutbound(), false)

  // 5. Re-enabling tailnetOutbound resumes paired tsnet device automatically without re-pairing
  await svc.setTailnetOutbound(true)
  await waitFor(() => svc.remoteClient.listDevices()[0]?.status === 'connected')
  assert.equal(svc.remoteClient.listDevices()[0]?.hasGrant, true)
})

test('8-digit pairing code accepts hyphen/space formatting and rejects codes shorter than 8 chars', async (t) => {
  const host = new RemoteControlHost({ ctx: new Context(), getNodeHostname: () => 'host' })
  await host.start()
  const bridge = mockBridge(host, '48291735')
  const client = new RemoteControlClient({
    sidecar: { call: (...args) => bridge.call(...args) },
    getNodeHostname: () => 'ctrl',
    isTsnetRunning: () => true,
  })
  t.after(async () => {
    client.dispose()
    await host.dispose()
  })

  // Shorter than 8 digits must be rejected
  await assert.rejects(
    client.connectDevice({ mode: 'tsnet', targetUrl: 'https://peer.tail9c0b88.ts.net', pairingCode: '1234567' }),
    /8-digit|8–128/i,
  )

  // Formatted 8-digit code (`4829-1735`) matches normalized host code (`48291735`)
  const req = await client.connectDevice({
    mode: 'tsnet',
    targetUrl: 'https://peer.tail9c0b88.ts.net',
    pairingCode: '4829-1735',
  })
  assert.equal(req.status, 'pending-approval')
  await host.decideIncomingRequest(req.requestId, true)
  await waitFor(() => client.listDevices()[0]?.status === 'connected')
})

test('SidecarManager auto-recovers execute permission when pnpm extracts binary as 0644', async (t) => {
  if (process.platform === 'win32') return
  const dir = await mkdtemp(join(tmpdir(), 'dsh-tailscale-chmod-'))
  const binaryCopy = join(dir, 'dsh-tailscale-sidecar-test')
  const stateDir = join(dir, 'tsnet-state')
  await copyFile(resolveDefaultBinaryPath(), binaryCopy)
  await chmod(binaryCopy, 0o644)

  const manager = new SidecarManager({
    binaryPath: binaryCopy,
    hostname: 'dsh-chmod-test',
    stateDir,
  })
  t.after(async () => {
    await manager.dispose()
    await rm(dir, { recursive: true, force: true })
  })

  await manager.ensureStarted()
  assert.equal(manager.isProcessRunning(), true)
  const st = await manager.status()
  assert.equal(st.backendState, 'Stopped')
})

test('RemoteControlHost + RemoteControlClient sync session controls and switch permission/model remotely', async (t) => {
  const ctx = new Context()
  const applied = { preset: 'auto-review', model: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high' } }
  ctx.provide('sessionController')
  ctx.set('sessionController', {
    list: async () => ({
      items: [{ sessionId: 'sess-ctrl-1', title: 'Remote Task', running: false, blank: false, updatedAt: Date.now() }],
    }),
    events: async () => ({ events: [] }),
    projections: async () => ({
      baseline: {
        values: {
          permissions: { preset: applied.preset },
          plan: { active: true, pending: false },
          modelSelection: applied.model,
        },
      },
    }),
    selectModel: async ({ provider, model, reasoningEffort }) => {
      applied.model = { provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) }
      return { selected: applied.model }
    },
  })
  ctx.provide('permissionPresets')
  ctx.set('permissionPresets', {
    catalog: () => ({
      defaultPreset: 'auto-review',
      options: [
        { value: 'auto-review', name: 'Auto Review' },
        { value: 'workspace-write', name: 'Workspace Write' },
        { value: 'read-only', name: 'Read Only' },
      ],
    }),
    set: async ({ preset }) => {
      applied.preset = preset
      return { preset }
    },
  })
  ctx.provide('llm')
  ctx.set('llm', {
    listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }],
    listModels: async () => [
      { id: 'deepseek-chat', name: 'DeepSeek Chat' },
      { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner' },
    ],
  })

  const host = new RemoteControlHost({ ctx, getNodeHostname: () => 'remote-host' })
  await host.start()
  const bridge = mockBridge(host)
  const client = new RemoteControlClient({
    sidecar: { call: (...args) => bridge.call(...args) },
    getNodeHostname: () => 'local-ctrl',
    isTsnetRunning: () => true,
  })
  t.after(async () => {
    client.dispose()
    await host.dispose()
  })

  const { id, requestId } = await client.connectDevice({ mode: 'tsnet', targetUrl: 'https://remote.tail.ts.net' })
  await host.decideIncomingRequest(requestId, true)
  await waitFor(() => client.listDevices()[0]?.status === 'connected')

  const initial = await client.getRemoteSession(id, 'sess-ctrl-1')
  assert.equal(initial.controls?.permissionPreset, 'auto-review')
  assert.equal(initial.controls?.planActive, true)
  assert.equal(initial.controls?.model?.model, 'deepseek-chat')
  assert.equal(initial.controls?.permissionOptions?.length, 3)
  assert.equal(initial.controls?.modelOptions?.length, 2)

  await client.setRemoteSessionPermission(id, 'sess-ctrl-1', 'workspace-write')
  await client.selectRemoteSessionModel(id, 'sess-ctrl-1', 'deepseek', 'deepseek-reasoner', 'medium')

  const updated = await client.getRemoteSession(id, 'sess-ctrl-1')
  assert.equal(updated.controls?.permissionPreset, 'workspace-write')
  assert.equal(updated.controls?.model?.model, 'deepseek-reasoner')
  assert.equal(updated.controls?.model?.reasoningEffort, 'medium')
})

test('Custom local/remote device name & icon persist and unassigned sessions get isolated scratch subdirs', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-profile-scratch-'))
  const hostStateDir = join(dir, 'host')
  const clientStateDir = join(dir, 'client')

  const createCalls = []
  let seq = 0
  const hostCtx = new Context()
  hostCtx.provide('connection')
  hostCtx.set('connection', { fetch: { register: () => () => {} } })
  hostCtx.provide('workspaceRegistry')
  hostCtx.set('workspaceRegistry', {
    list: () => [{ id: 'ws-proj', title: 'MyProj', path: '/tmp/myproj', sessionIds: [] }],
    archivedSessionIds: [],
  })
  hostCtx.provide('sessionController')
  hostCtx.set('sessionController', {
    list: async () => ({ items: [] }),
    create: async (req) => {
      createCalls.push(req)
      return { sessionId: `sess-${++seq}` }
    },
  })

  const hostSvc = new TailscaleService(hostCtx, { stateDir: hostStateDir })
  await hostSvc.loadPreferences()
  await hostSvc.remoteHost.start()

  const clientCtx = new Context()
  clientCtx.provide('connection')
  clientCtx.set('connection', { fetch: { register: () => () => {} } })
  const clientSvc = new TailscaleService(clientCtx, { stateDir: clientStateDir })
  await clientSvc.loadPreferences()
  await clientSvc.remoteHost.start()

  const bridge = mockBridge(hostSvc.remoteHost)
  clientSvc.tsnetRunning = true
  clientSvc.sidecar.call = (...args) => bridge.call(...args)

  t.after(async () => {
    clientSvc.remoteClient.dispose()
    await clientSvc.remoteHost.dispose()
    hostSvc.remoteClient.dispose()
    await hostSvc.remoteHost.dispose()
    await rm(dir, { recursive: true, force: true })
  })

  // 1. Customize host device name & icon and verify persistence
  await hostSvc.updateLocalDeviceProfile({ name: 'Mac Mini Studio', icon: 'mac-mini' })
  assert.equal(hostSvc.remoteHost.getDeviceName(), 'Mac Mini Studio')
  assert.equal(hostSvc.remoteHost.getDeviceIcon(), 'mac-mini')

  const hostSvcReloaded = new TailscaleService(new Context(), { stateDir: hostStateDir })
  await hostSvcReloaded.loadPreferences()
  assert.equal(hostSvcReloaded.remoteHost.getDeviceName(), 'Mac Mini Studio')
  assert.equal(hostSvcReloaded.remoteHost.getDeviceIcon(), 'mac-mini')

  // 2. Connect client to host -> inherits host's friendly name & icon
  const pending = await clientSvc.remoteClient.connectDevice({
    mode: 'tsnet',
    targetUrl: 'https://mac-mini.tail9c0b88.ts.net',
  })
  await hostSvc.remoteHost.decideIncomingRequest(pending.requestId, true)
  await waitFor(() => clientSvc.remoteClient.listDevices()[0]?.status === 'connected')

  const connected = clientSvc.remoteClient.listDevices()[0]
  assert.equal(connected.name, 'Mac Mini Studio')
  assert.equal(connected.icon, 'mac-mini')

  // 3. Customize remote device name & icon locally -> survives refresh & restart
  const edited = clientSvc.updateRemoteDeviceProfile(connected.id, { name: '客厅 Mac mini', icon: 'desktop' })
  assert.equal(edited.device.name, '客厅 Mac mini')
  assert.equal(edited.device.icon, 'desktop')
  await clientSvc.refreshRemoteDevice(connected.id)
  assert.equal(clientSvc.remoteClient.listDevices()[0].name, '客厅 Mac mini')
  assert.equal(clientSvc.remoteClient.listDevices()[0].icon, 'desktop')

  // 4. Workspace session creation passes ONLY workspaceId (never both workspaceId and cwd)
  await clientSvc.remoteClient.createRemoteSession(connected.id, 'ws-proj')
  assert.deepEqual(createCalls[0], { workspaceId: 'ws-proj' })

  // 5. Both local and remote unassigned ("无项目") sessions allocate distinct real subdirectories under scratch/
  await clientSvc.remoteClient.createRemoteSession(connected.id, undefined, undefined)
  await clientSvc.remoteClient.createRemoteSession(connected.id, undefined, undefined)
  const localScratch = await hostSvc.createLocalScratchSession()
  const dir1 = createCalls[1]?.cwd
  const dir2 = createCalls[2]?.cwd
  const dir3 = localScratch.cwd
  assert.equal(createCalls[1]?.workspaceId, undefined)
  assert.equal(createCalls[2]?.workspaceId, undefined)
  assert.equal(createCalls[3]?.workspaceId, undefined)
  assert.ok(typeof dir1 === 'string' && dir1.startsWith(join(hostStateDir, 'scratch', 'session-')))
  assert.ok(typeof dir2 === 'string' && dir2.startsWith(join(hostStateDir, 'scratch', 'session-')))
  assert.ok(typeof dir3 === 'string' && dir3.startsWith(join(hostStateDir, 'scratch', 'session-')))
  assert.equal(new Set([dir1, dir2, dir3]).size, 3)
  assert.ok((await stat(dir1)).isDirectory())
  assert.ok((await stat(dir2)).isDirectory())
  assert.ok((await stat(dir3)).isDirectory())
})

test('Zero-config LAN direct mode auto-generates URL, 8-digit code, and pinned self-signed TLS cert', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-zero-lan-'))
  const hostStateDir = join(dir, 'host')
  const clientStateDir = join(dir, 'client')

  const mountSvc = async (stateDir) => {
    const ctx = new Context()
    ctx.provide('connection')
    ctx.set('connection', { fetch: { register: () => () => {} } })
    const fork = ctx.plugin(TailscaleService, { stateDir })
    await fork.await()
    return { fork, svc: ctx.get('tailscale') }
  }

  let host = await mountSvc(hostStateDir)
  let client = await mountSvc(clientStateDir)
  t.after(async () => {
    await client?.fork?.dispose()
    await host?.fork?.dispose()
    await rm(dir, { recursive: true, force: true })
  })

  // 1. Enable LAN direct with ZERO config and ZERO explicit pairing code -> auto URL + auto 8-digit code
  const snap = await host.svc.directListener(true)
  assert.equal(snap.config.directActive, true)
  const lanUrl = snap.config.directOrigin
  const lanCode = snap.config.directPairingCode
  assert.ok(typeof lanUrl === 'string' && lanUrl.startsWith('https://'))
  assert.ok(typeof lanCode === 'string' && /^\d{4}-\d{4}$/.test(lanCode))
  assert.ok(typeof snap.config.directCertFingerprint === 'string' && snap.config.directCertFingerprint.length > 20)

  // 2. Wrong pairing code is still rejected
  await assert.rejects(
    client.svc.remoteClient.connectDevice({ mode: 'direct', targetUrl: lanUrl, pairingCode: '0000-0000' }),
    /rejected/,
  )

  // 3. Correct URL + auto-generated 8-digit code pairs cleanly without any CA setup
  const pending = await client.svc.remoteClient.connectDevice({
    mode: 'direct',
    targetUrl: lanUrl,
    pairingCode: lanCode,
  })
  assert.equal(pending.status, 'pending-approval')
  await host.svc.remoteHost.decideIncomingRequest(pending.requestId, true)
  await waitFor(() => client.svc.remoteClient.listDevices()[0]?.status === 'connected')

  // 4. Restart both host and client -> same LAN URL, same pinned cert, reconnects automatically
  await client.fork.dispose()
  await host.fork.dispose()
  host = await mountSvc(hostStateDir)
  assert.equal(host.svc.remoteHost.directActive, true)
  assert.equal(host.svc.remoteHost.getDirectOrigin(), lanUrl)
  client = await mountSvc(clientStateDir)
  await waitFor(() => client.svc.remoteClient.listDevices()[0]?.status === 'connected')

  // 5. Replacing host's LAN TLS certificate (MITM / cert swap) is rejected by fingerprint pinning
  await host.fork.dispose()
  await rm(join(hostStateDir, 'lan-tls'), { recursive: true, force: true })
  host = await mountSvc(hostStateDir)
  assert.equal(host.svc.remoteHost.directActive, true)
  assert.equal(host.svc.remoteHost.getDirectOrigin(), lanUrl)
  await assert.rejects(
    client.svc.remoteClient.refreshDeviceTree(pending.id),
    /TLS certificate fingerprint mismatch/i,
  )
})
