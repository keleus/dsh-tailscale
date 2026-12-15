import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-connection'
import type { TailscaleService } from './index.js'
import type { DeviceIconId, LoginParams, SaveConnectionInput } from './types.js'

const NO_STORE_HEADERS = {
  'cache-control': 'no-store',
  'content-type': 'application/json; charset=utf-8',
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: NO_STORE_HEADERS,
  })
}

function errorResponse(error: unknown, status = 400): Response {
  const message = error instanceof Error ? error.message : String(error)
  return jsonResponse({ ok: false, error: message }, status)
}

async function readJsonBody<T extends Record<string, unknown>>(request: Request): Promise<T> {
  if (request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json')
    throw new Error('Expected JSON')
  const text = await request.text()
  if (text.length > 262144) throw new Error('Request too large')
  if (!text.trim()) return {} as T
  try {
    const parsed: unknown = JSON.parse(text)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error('request body must be a JSON object')
    }
    return parsed as T
  } catch (err) {
    throw new Error(`invalid JSON body: ${err instanceof Error ? err.message : String(err)}`)
  }
}

/**
 * Registers owner-only HTTP routes under `/api/tailscale/*` via DSH's `ctx.connection.fetch`.
 * These routes inherit DSH's authentication, Host/Origin fence, and work over both Web and Desktop IPC.
 */
export function registerTailscaleRoutes(ctx: Context, service: TailscaleService): () => void {
  const disposers: Array<() => void | Promise<void>> = []

  const addRoute = (
    path: string,
    methods: ('GET' | 'POST')[],
    handler: (request: Request) => Promise<Response>,
  ): void => {
    const dispose = ctx.connection.fetch.register({
      path,
      methods,
      requestBody: 'buffered',
      fetch: async (request) => {
        try {
          return await handler(request)
        } catch (err) {
          return errorResponse(err, 400)
        }
      },
    })
    disposers.push(dispose)
  }

  addRoute('/api/tailscale/status', ['GET'], async () => {
    const snapshot = await service.getSnapshot()
    return jsonResponse({ ok: true, data: snapshot })
  })

  addRoute('/api/tailscale/login', ['POST'], async (request) => {
    const body = await readJsonBody<{
      hostname?: string
      authKey?: string
      controlUrl?: string
      ephemeral?: boolean
    }>(request)
    const params: LoginParams = {
      hostname: typeof body.hostname === 'string' ? body.hostname : undefined,
      authKey: typeof body.authKey === 'string' ? body.authKey : undefined,
      controlUrl: typeof body.controlUrl === 'string' ? body.controlUrl : undefined,
      ephemeral: typeof body.ephemeral === 'boolean' ? body.ephemeral : undefined,
    }
    const snapshot = await service.login(params)
    return jsonResponse({ ok: true, data: snapshot })
  })

  addRoute('/api/tailscale/logout', ['POST'], async () => {
    const snapshot = await service.logout()
    return jsonResponse({ ok: true, data: snapshot })
  })

  addRoute('/api/tailscale/expose', ['POST'], async (request) => {
    const body = await readJsonBody<{
      enabled?: boolean
      targetUrl?: string
      preferHttps?: boolean
      pairingCode?: string
    }>(request)
    if (typeof body.enabled !== 'boolean') throw new Error('Explicit exposure state required')
    if (body.pairingCode !== undefined && typeof body.pairingCode !== 'string')
      throw new Error('Invalid pairing code')
    const enabled = body.enabled
    if (enabled) {
      const snapshot = await service.expose({
        targetUrl: typeof body.targetUrl === 'string' ? body.targetUrl : undefined,
        preferHttps: typeof body.preferHttps === 'boolean' ? body.preferHttps : undefined,
        pairingCode: typeof body.pairingCode === 'string' ? body.pairingCode : undefined,
      })
      return jsonResponse({ ok: true, data: snapshot })
    }
    const snapshot = await service.unexpose()
    return jsonResponse({ ok: true, data: snapshot })
  })

  addRoute('/api/tailscale/direct', ['POST'], async (request) => {
    const body = await readJsonBody<{ enabled?: boolean; pairingCode?: string }>(request)
    if (typeof body.enabled !== 'boolean') throw new Error('Explicit direct listener state required')
    const snapshot = await service.directListener(
      body.enabled,
      typeof body.pairingCode === 'string' ? body.pairingCode : '',
    )
    return jsonResponse({ ok: true, data: snapshot })
  })

  addRoute('/api/tailscale/outbound', ['POST'], async (request) => {
    const body = await readJsonBody<{ enabled?: boolean }>(request)
    if (typeof body.enabled !== 'boolean') throw new Error('Explicit outbound state required')
    const snapshot = await service.setTailnetOutbound(body.enabled)
    return jsonResponse({ ok: true, data: snapshot })
  })

  addRoute('/api/tailscale/connections/save', ['POST'], async (request) => {
    const body = await readJsonBody<{
      id?: string
      name?: string
      mode?: string
      targetUrl?: string
      pairingCode?: string
      localPort?: number
      insecureSkipVerify?: boolean
    }>(request)
    if (typeof body.name !== 'string' || !body.name.trim()) {
      return errorResponse('name is required', 400)
    }
    if (typeof body.targetUrl !== 'string' || !body.targetUrl.trim()) {
      return errorResponse('targetUrl is required', 400)
    }
    if (body.insecureSkipVerify || body.localPort || body.pairingCode)
      throw new Error('Save the address only. Enter the code when pairing.')
    const input: SaveConnectionInput = {
      id: typeof body.id === 'string' ? body.id : undefined,
      name: body.name,
      mode: body.mode === 'tsnet' ? 'tsnet' : 'direct',
      targetUrl: body.targetUrl,
    }
    const result = await service.saveConnection(input)
    return jsonResponse({ ok: true, data: result })
  })

  addRoute('/api/tailscale/connections/delete', ['POST'], async (request) => {
    const body = await readJsonBody<{ id?: string }>(request)
    if (typeof body.id !== 'string' || !body.id.trim()) {
      return errorResponse('id is required', 400)
    }
    const snapshot = await service.deleteConnection(body.id.trim())
    return jsonResponse({ ok: true, data: snapshot })
  })

  addRoute('/api/tailscale/connections/test', ['POST'], async (request) => {
    const body = await readJsonBody<{
      id?: string
      targetUrl?: string
      pairingCode?: string
    }>(request)
    const result = await service.testConnection({
      id: typeof body.id === 'string' ? body.id.trim() : undefined,
      targetUrl: typeof body.targetUrl === 'string' ? body.targetUrl.trim() : undefined,
      pairingCode: typeof body.pairingCode === 'string' ? body.pairingCode : undefined,
    })
    return jsonResponse({ ok: true, data: result })
  })

  addRoute('/api/tailscale/ping', ['POST'], async (request) => {
    const body = await readJsonBody<{ target?: string }>(request)
    if (typeof body.target !== 'string' || !body.target.trim()) {
      return errorResponse('target is required', 400)
    }
    const result = await service.ping(body.target.trim())
    return jsonResponse({ ok: true, data: result })
  })

  addRoute('/api/tailscale/open-url', ['POST'], async (request) => {
    const body = await readJsonBody<{ url?: string }>(request)
    if (typeof body.url !== 'string' || !body.url.trim()) {
      return errorResponse('url is required', 400)
    }
    const opened = await service.openExternalUrl(body.url.trim())
    return jsonResponse({ ok: true, data: { url: opened } })
  })

  /* ── Remote Control & Multi-Device Forwarding Routes ─────────────────── */

  addRoute('/api/tailscale/rc/state', ['GET'], async () => {
    return jsonResponse({ ok: true, data: service.getRemoteControlState() })
  })

  addRoute('/api/tailscale/rc/local/profile', ['POST'], async (request) => {
    const body = await readJsonBody<{ name?: string; icon?: string }>(request)
    const result = await service.updateLocalDeviceProfile({
      name: typeof body.name === 'string' ? body.name : undefined,
      icon: typeof body.icon === 'string' ? (body.icon as DeviceIconId) : undefined,
    })
    return jsonResponse({ ok: true, data: result })
  })

  addRoute('/api/tailscale/rc/local/scratch/create', ['POST'], async () => {
    const created = await service.createLocalScratchSession()
    return jsonResponse({ ok: true, data: created })
  })

  addRoute('/api/tailscale/rc/devices/profile', ['POST'], async (request) => {
    const body = await readJsonBody<{ deviceId?: string; name?: string; icon?: string }>(request)
    if (typeof body.deviceId !== 'string' || !body.deviceId.trim()) {
      return errorResponse('deviceId is required', 400)
    }
    const result = service.updateRemoteDeviceProfile(body.deviceId.trim(), {
      name: typeof body.name === 'string' ? body.name : undefined,
      icon: typeof body.icon === 'string' ? (body.icon as DeviceIconId) : undefined,
    })
    return jsonResponse({ ok: true, data: result })
  })

  addRoute('/api/tailscale/rc/incoming/decide', ['POST'], async (request) => {
    const body = await readJsonBody<{ requestId?: string; approve?: boolean }>(request)
    if (typeof body.requestId !== 'string' || !body.requestId.trim()) {
      return errorResponse('requestId is required', 400)
    }
    const result = await service.decideIncomingAuth(body.requestId.trim(), body.approve === true)
    return jsonResponse({ ok: true, data: result })
  })

  addRoute('/api/tailscale/rc/grants/revoke', ['POST'], async (request) => {
    const body = await readJsonBody<{ grantId?: string }>(request)
    if (typeof body.grantId !== 'string' || !body.grantId.trim()) {
      return errorResponse('grantId is required', 400)
    }
    const state = await service.revokeAuthorizedController(body.grantId.trim())
    return jsonResponse({ ok: true, data: state })
  })

  addRoute('/api/tailscale/rc/devices/connect', ['POST'], async (request) => {
    const body = await readJsonBody<{
      id?: string
      name?: string
      mode?: string
      targetUrl?: string
      pairingCode?: string
    }>(request)
    if (typeof body.targetUrl !== 'string' || !body.targetUrl.trim()) {
      return errorResponse('targetUrl is required', 400)
    }
    const result = await service.connectRemoteDevice({
      id: typeof body.id === 'string' ? body.id.trim() : undefined,
      name: typeof body.name === 'string' ? body.name.trim() : undefined,
      mode: body.mode === 'tsnet' ? 'tsnet' : 'direct',
      targetUrl: body.targetUrl.trim(),
      pairingCode: typeof body.pairingCode === 'string' ? body.pairingCode : undefined,
    })
    return jsonResponse({ ok: true, data: result })
  })

  addRoute('/api/tailscale/rc/devices/refresh', ['POST'], async (request) => {
    const body = await readJsonBody<{ deviceId?: string }>(request)
    if (typeof body.deviceId !== 'string' || !body.deviceId.trim()) {
      return errorResponse('deviceId is required', 400)
    }
    const result = await service.refreshRemoteDevice(body.deviceId.trim())
    return jsonResponse({ ok: true, data: result })
  })

  addRoute('/api/tailscale/rc/devices/disconnect', ['POST'], async (request) => {
    const body = await readJsonBody<{ deviceId?: string }>(request)
    if (typeof body.deviceId !== 'string' || !body.deviceId.trim()) {
      return errorResponse('deviceId is required', 400)
    }
    const state = await service.disconnectRemoteDevice(body.deviceId.trim())
    return jsonResponse({ ok: true, data: state })
  })

  addRoute('/api/tailscale/rc/devices/remove', ['POST'], async (request) => {
    const body = await readJsonBody<{ deviceId?: string }>(request)
    if (typeof body.deviceId !== 'string' || !body.deviceId.trim()) {
      return errorResponse('deviceId is required', 400)
    }
    const state = await service.removeRemoteDevice(body.deviceId.trim())
    return jsonResponse({ ok: true, data: state })
  })

  addRoute('/api/tailscale/rc/devices/session', ['POST'], async (request) => {
    const body = await readJsonBody<{ deviceId?: string; sessionId?: string }>(request)
    if (typeof body.deviceId !== 'string' || !body.deviceId.trim()) {
      return errorResponse('deviceId is required', 400)
    }
    if (typeof body.sessionId !== 'string' || !body.sessionId.trim()) {
      return errorResponse('sessionId is required', 400)
    }
    const detail = await service.getRemoteSessionDetail(body.deviceId.trim(), body.sessionId.trim())
    return jsonResponse({ ok: true, data: detail })
  })

  addRoute('/api/tailscale/rc/devices/session/create', ['POST'], async (request) => {
    const body = await readJsonBody<{ deviceId?: string; workspaceId?: string; cwd?: string }>(request)
    if (typeof body.deviceId !== 'string' || !body.deviceId.trim()) {
      return errorResponse('deviceId is required', 400)
    }
    const created = await service.remoteClient.createRemoteSession(
      body.deviceId.trim(),
      typeof body.workspaceId === 'string' ? body.workspaceId : undefined,
      typeof body.cwd === 'string' ? body.cwd : undefined,
    )
    return jsonResponse({
      ok: true,
      data: { ...created, state: service.getRemoteControlState() },
    })
  })

  addRoute('/api/tailscale/rc/devices/session/prompt', ['POST'], async (request) => {
    const body = await readJsonBody<{ deviceId?: string; sessionId?: string; text?: string }>(request)
    if (typeof body.deviceId !== 'string' || !body.deviceId.trim()) {
      return errorResponse('deviceId is required', 400)
    }
    if (typeof body.sessionId !== 'string' || !body.sessionId.trim()) {
      return errorResponse('sessionId is required', 400)
    }
    if (typeof body.text !== 'string' || !body.text.trim()) {
      return errorResponse('text is required', 400)
    }
    await service.remoteClient.sendRemotePrompt(body.deviceId.trim(), body.sessionId.trim(), body.text.trim())
    return jsonResponse({ ok: true, data: { accepted: true } })
  })

  addRoute('/api/tailscale/rc/devices/session/cancel', ['POST'], async (request) => {
    const body = await readJsonBody<{ deviceId?: string; sessionId?: string }>(request)
    if (typeof body.deviceId !== 'string' || !body.deviceId.trim()) {
      return errorResponse('deviceId is required', 400)
    }
    if (typeof body.sessionId !== 'string' || !body.sessionId.trim()) {
      return errorResponse('sessionId is required', 400)
    }
    await service.remoteClient.cancelRemoteSession(body.deviceId.trim(), body.sessionId.trim())
    return jsonResponse({ ok: true, data: { cancelled: true } })
  })

  addRoute('/api/tailscale/rc/devices/session/permission', ['POST'], async (request) => {
    const body = await readJsonBody<{ deviceId?: string; sessionId?: string; preset?: string }>(request)
    if (typeof body.deviceId !== 'string' || !body.deviceId.trim()) {
      return errorResponse('deviceId is required', 400)
    }
    if (typeof body.sessionId !== 'string' || !body.sessionId.trim()) {
      return errorResponse('sessionId is required', 400)
    }
    if (typeof body.preset !== 'string' || !body.preset.trim()) {
      return errorResponse('preset is required', 400)
    }
    await service.remoteClient.setRemoteSessionPermission(
      body.deviceId.trim(),
      body.sessionId.trim(),
      body.preset.trim(),
    )
    return jsonResponse({ ok: true, data: { updated: true } })
  })

  addRoute('/api/tailscale/rc/devices/session/model', ['POST'], async (request) => {
    const body = await readJsonBody<{
      deviceId?: string
      sessionId?: string
      provider?: string
      model?: string
      reasoningEffort?: string
    }>(request)
    if (typeof body.deviceId !== 'string' || !body.deviceId.trim()) {
      return errorResponse('deviceId is required', 400)
    }
    if (typeof body.sessionId !== 'string' || !body.sessionId.trim()) {
      return errorResponse('sessionId is required', 400)
    }
    if (typeof body.provider !== 'string' || !body.provider.trim()) {
      return errorResponse('provider is required', 400)
    }
    if (typeof body.model !== 'string' || !body.model.trim()) {
      return errorResponse('model is required', 400)
    }
    await service.remoteClient.selectRemoteSessionModel(
      body.deviceId.trim(),
      body.sessionId.trim(),
      body.provider.trim(),
      body.model.trim(),
      typeof body.reasoningEffort === 'string' ? body.reasoningEffort.trim() || undefined : undefined,
    )
    return jsonResponse({ ok: true, data: { updated: true } })
  })

  addRoute('/api/tailscale/rc/devices/approval/decide', ['POST'], async (request) => {
    const body = await readJsonBody<{
      deviceId?: string
      approvalId?: string
      decision?: string
    }>(request)
    if (typeof body.deviceId !== 'string' || !body.deviceId.trim()) {
      return errorResponse('deviceId is required', 400)
    }
    if (typeof body.approvalId !== 'string' || !body.approvalId.trim()) {
      return errorResponse('approvalId is required', 400)
    }
    const decision = body.decision === 'allowed-once' ? 'allowed-once' : 'rejected'
    await service.remoteClient.decideRemoteApproval(body.deviceId.trim(), body.approvalId.trim(), decision)
    return jsonResponse({ ok: true, data: { decided: true, decision } })
  })

  addRoute('/api/tailscale/rc/devices/question/answer', ['POST'], async (request) => {
    const body = await readJsonBody<{
      deviceId?: string
      questionId?: string
      answers?: Record<string, string | string[]>
    }>(request)
    if (typeof body.deviceId !== 'string' || !body.deviceId.trim()) {
      return errorResponse('deviceId is required', 400)
    }
    if (typeof body.questionId !== 'string' || !body.questionId.trim()) {
      return errorResponse('questionId is required', 400)
    }
    await service.remoteClient.answerRemoteQuestion(
      body.deviceId.trim(),
      body.questionId.trim(),
      body.answers ?? {},
    )
    return jsonResponse({ ok: true, data: { answered: true } })
  })

  return () => {
    for (const dispose of disposers) {
      void dispose()
    }
  }
}
