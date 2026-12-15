import { Component, useCallback, useEffect, useState, type ReactNode } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {
  ConnectionMode,
  ConnectionTestResult,
  PeerInfo,
  PingResult,
  SavedConnection,
  TailscaleApiSnapshot,
} from '../types.js'
import { tailscaleApi } from './api.js'
import { refreshRcState, setRcSnapshot, useRemoteControlStore } from './remote-store.js'

export type TailscaleSettingsProps = PropsLocale<'tailscaleP2p'>

function formatBackendState(state: string, t: TailscaleSettingsProps['t']): { label: string; cls: string } {
  switch (state) {
    case 'Running':
      return { label: t('stateRunning'), cls: 'dsh-ts-badge dsh-ts-badge-ok' }
    case 'NeedsLogin':
      return { label: t('stateNeedsLogin'), cls: 'dsh-ts-badge dsh-ts-badge-warn' }
    case 'NeedsMachineAuth':
      return { label: t('stateNeedsMachineAuth'), cls: 'dsh-ts-badge dsh-ts-badge-warn' }
    case 'Starting':
      return { label: t('stateStarting'), cls: 'dsh-ts-badge dsh-ts-badge-accent' }
    default:
      return { label: t('stateStopped'), cls: 'dsh-ts-badge' }
  }
}

function maskPairingCode(code: string): string {
  if (!code) return ''
  if (code.length <= 4) return '••••'
  return `••••${code.slice(-4)}`
}

function generateRandomPairingCode(): string {
  const bytes = new Uint8Array(6)
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes)
  } else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256)
  }
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('').toUpperCase()
  return `${hex.slice(0, 4)}-${hex.slice(4, 8)}-${hex.slice(8, 12)}`
}

class PanelErrorBoundary extends Component<
  { children: ReactNode },
  { error: Error | null }
> {
  override state: { error: Error | null } = { error: null }

  static getDerivedStateFromError(error: Error): { error: Error } {
    return { error }
  }

  override render(): ReactNode {
    if (this.state.error) {
      return (
        <div className="dsh-ts-root">
          <div className="dsh-ts-error" role="alert">
            <strong>Tailscale P2P UI Error:</strong> {this.state.error.message}
          </div>
          <div>
            <button
              type="button"
              className="dsh-ts-btn"
              onClick={() => this.setState({ error: null })}
            >
              Retry
            </button>
          </div>
        </div>
      )
    }
    return this.props.children
  }
}

export function TailscaleSettings(props: TailscaleSettingsProps) {
  return (
    <PanelErrorBoundary>
      <TailscaleSettingsInner {...props} />
    </PanelErrorBoundary>
  )
}

function TailscaleSettingsInner({ t }: TailscaleSettingsProps) {
  const { rc } = useRemoteControlStore()
  const [snapshot, setSnapshot] = useState<TailscaleApiSnapshot | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // Embedded tsnet login & server expose form state
  const [hostname, setHostname] = useState('')
  const [controlUrl, setControlUrl] = useState('')
  const [authKey, setAuthKey] = useState('')
  const [showAdvanced, setShowAdvanced] = useState(false)
  const [preferHttps, setPreferHttps] = useState(true)
  const [serverPairingCode, setServerPairingCode] = useState('')

  // Saved LAN / existing-P2P direct connections form state
  const [showConnForm, setShowConnForm] = useState(false)
  const [editingConnId, setEditingConnId] = useState<string | null>(null)
  const [connMode, setConnMode] = useState<ConnectionMode>('direct')
  const [connName, setConnName] = useState('')
  const [connUrl, setConnUrl] = useState('')
  const [connPairingCode, setConnPairingCode] = useState('')
  const [revealedCodes, setRevealedCodes] = useState<Record<string, boolean>>({})
  const [testResults, setTestResults] = useState<Record<string, ConnectionTestResult>>({})
  const [testingConnId, setTestingConnId] = useState<string | null>(null)

  // Quick tsnet connect & peer ping state
  const [manualTarget, setManualTarget] = useState('')
  const [copiedKey, setCopiedKey] = useState<string | null>(null)
  const [pingResults, setPingResults] = useState<Record<string, PingResult>>({})
  const [pingingTarget, setPingingTarget] = useState<string | null>(null)
  const [showAllPeers, setShowAllPeers] = useState(false)
  const [showLogs, setShowLogs] = useState(false)

  const loadStatus = useCallback(async (syncInputs = false) => {
    try {
      const next = await tailscaleApi.getStatus()
      setSnapshot(next)
      if (syncInputs) {
        setHostname(next.config.hostname)
        setControlUrl(next.config.controlUrl)
        setPreferHttps(next.config.preferHttps)
        setServerPairingCode(next.config.serverPairingCode)
      }
      setError(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [])

  useEffect(() => {
    void loadStatus(true)
  }, [loadStatus])

  useEffect(() => {
    const state = snapshot?.status.backendState
    const intervalMs = state === 'NeedsLogin' || state === 'Starting' ? 1500 : 5000
    const timer = window.setInterval(() => {
      void loadStatus(false)
    }, intervalMs)
    return () => window.clearInterval(timer)
  }, [snapshot?.status.backendState, loadStatus])

  const copyText = useCallback(async (key: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value)
      setCopiedKey(key)
      window.setTimeout(() => {
        setCopiedKey((cur) => (cur === key ? null : cur))
      }, 1800)
    } catch {
      // Clipboard may be unavailable in restricted contexts
    }
  }, [])

  const handleLogin = useCallback(async () => {
    setBusy(true)
    setError(null)
    try {
      const next = await tailscaleApi.login({
        hostname: hostname.trim() || undefined,
        controlUrl: controlUrl.trim() || undefined,
        authKey: authKey.trim() || undefined,
      })
      setSnapshot(next)
      setAuthKey('')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }, [hostname, controlUrl, authKey])

  const handleLogout = useCallback(async () => {
    setBusy(true)
    setError(null)
    try {
      const next = await tailscaleApi.logout()
      setSnapshot(next)
      setPingResults({})
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }, [])

  const handleToggleExpose = useCallback(async () => {
    if (!snapshot) return
    setBusy(true)
    setError(null)
    try {
      const enabled = !snapshot.status.expose.active
      const next = await tailscaleApi.expose({
        enabled,
        preferHttps,
        pairingCode: serverPairingCode.trim(),
      })
      setSnapshot(next)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }, [snapshot, preferHttps, serverPairingCode])

  const handleRecheckHttps = useCallback(async () => {
    setBusy(true)
    setError(null)
    try {
      const latest = await tailscaleApi.getStatus()
      setSnapshot(latest)
      const certsReady =
        latest.status.self?.httpsCertsEnabled === true ||
        (latest.status.self?.certDomains?.length ?? 0) > 0
      // If currently exposed over plain HTTP fallback and HTTPS certs just became available, upgrade to :443 immediately
      if (certsReady && latest.status.expose.active && !latest.status.expose.httpsEnabled) {
        const upgraded = await tailscaleApi.expose({
          enabled: true,
          preferHttps: true,
          pairingCode: serverPairingCode.trim(),
        })
        setSnapshot(upgraded)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }, [serverPairingCode])

  const openNewConnectionForm = useCallback(() => {
    setEditingConnId(null)
    setConnMode('direct')
    setConnName('')
    setConnUrl('')
    setConnPairingCode('')
    setShowConnForm(true)
  }, [])

  const openEditConnectionForm = useCallback((conn: SavedConnection) => {
    setEditingConnId(conn.id)
    setConnMode(conn.mode)
    setConnName(conn.name)
    setConnUrl(conn.targetUrl)
    setConnPairingCode(conn.pairingCode)
    setShowConnForm(true)
  }, [])

  const handleSaveConnection = useCallback(async () => {
    setBusy(true)
    setError(null)
    try {
      const res = await tailscaleApi.saveConnection({
        id: editingConnId ?? undefined,
        name: connName.trim(),
        mode: connMode,
        targetUrl: connUrl.trim(),
        pairingCode: connPairingCode.trim(),
      })
      setSnapshot(res.snapshot)
      setShowConnForm(false)
      setEditingConnId(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }, [editingConnId, connName, connMode, connUrl, connPairingCode])

  const handleDeleteConnection = useCallback(async (id: string) => {
    setBusy(true)
    setError(null)
    try {
      const next = await tailscaleApi.deleteConnection(id)
      setSnapshot(next)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }, [])

  const handleTestSavedConnection = useCallback(async (conn: SavedConnection) => {
    setTestingConnId(conn.id)
    try {
      const res = await tailscaleApi.testConnection({ id: conn.id })
      setTestResults((prev) => ({ ...prev, [conn.id]: res }))
    } catch (err) {
      setTestResults((prev) => ({
        ...prev,
        [conn.id]: {
          reachable: false,
          isHttps: conn.targetUrl.startsWith('https://'),
          latencyMs: 0,
          error: err instanceof Error ? err.message : String(err),
        },
      }))
    } finally {
      setTestingConnId(null)
    }
  }, [])

  const openExternalUrl = useCallback(async (url: string, preOpened?: Window | null) => {
    const trimmed = url.trim()
    if (!trimmed) return
    const isDesktop = 'dshDesktop' in globalThis

    // Inside DSH Desktop (Electron), always ask the Host to launch the OS default browser.
    if (isDesktop) {
      if (preOpened && !preOpened.closed) preOpened.close()
      try {
        await tailscaleApi.openUrl(trimmed)
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
      }
      return
    }

    // In regular Web browsers, reuse a synchronously pre-opened window if available,
    // otherwise open a new tab directly and fall back to Host opener if blocked.
    if (preOpened && !preOpened.closed) {
      preOpened.location.href = trimmed
      return
    }
    const opened = window.open(trimmed, '_blank', 'noopener,noreferrer')
    if (opened !== null) return

    try {
      await tailscaleApi.openUrl(trimmed)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [])

  const handleOpenSavedConnection = useCallback(
    async (conn: SavedConnection) => {
      setBusy(true)
      setError(null)
      const isDesktop = 'dshDesktop' in globalThis
      // Pre-open blank tab synchronously on user click in regular web browsers to avoid popup blockers
      const preOpened = !isDesktop ? window.open('about:blank', '_blank') : null
      try {
        const res = await tailscaleApi.openSavedConnection(conn.id)
        setSnapshot(res.snapshot)
        await openExternalUrl(res.launchUrl, preOpened)
      } catch (err) {
        if (preOpened && !preOpened.closed) preOpened.close()
        setError(err instanceof Error ? err.message : String(err))
      } finally {
        setBusy(false)
      }
    },
    [openExternalUrl],
  )

  const handleConnect = useCallback(
    async (targetUrl: string) => {
      const trimmed = targetUrl.trim()
      if (!trimmed) return
      setBusy(true)
      setError(null)
      try {
        const res = await tailscaleApi.connect({ targetUrl: trimmed })
        setSnapshot(res.snapshot)
        if (trimmed === manualTarget.trim()) {
          setManualTarget('')
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
      } finally {
        setBusy(false)
      }
    },
    [manualTarget],
  )

  const handleRequestRemoteControl = useCallback(
    async (params: { name: string; mode: ConnectionMode; targetUrl: string; pairingCode?: string }) => {
      setBusy(true)
      setError(null)
      try {
        const res = await tailscaleApi.connectRemoteDevice(params)
        setRcSnapshot(res.state)
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
      } finally {
        setBusy(false)
      }
    },
    [],
  )

  const handleDecideIncoming = useCallback(async (requestId: string, approve: boolean) => {
    setBusy(true)
    setError(null)
    try {
      const res = await tailscaleApi.decideIncomingAuth(requestId, approve)
      setRcSnapshot(res.state)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }, [])

  const handleRevokeGrant = useCallback(async (grantId: string) => {
    setBusy(true)
    setError(null)
    try {
      const next = await tailscaleApi.revokeGrant(grantId)
      setRcSnapshot(next)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }, [])

  const handleRemoveRemoteDevice = useCallback(async (deviceId: string) => {
    setBusy(true)
    setError(null)
    try {
      const next = await tailscaleApi.removeRemoteDevice(deviceId)
      setRcSnapshot(next)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }, [])

  const handleDisconnect = useCallback(async (id: string) => {
    setBusy(true)
    setError(null)
    try {
      const next = await tailscaleApi.disconnect(id)
      setSnapshot(next)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }, [])

  const handlePing = useCallback(async (peer: PeerInfo) => {
    const target = peer.tailscaleIPs?.[0] || peer.dnsName || peer.hostname
    if (!target) return
    setPingingTarget(peer.id)
    try {
      const result = await tailscaleApi.ping(target)
      setPingResults((prev) => ({ ...prev, [peer.id]: result }))
    } catch (err) {
      setPingResults((prev) => ({
        ...prev,
        [peer.id]: {
          target,
          direct: false,
          latencyMs: 0,
          error: err instanceof Error ? err.message : String(err),
        },
      }))
    } finally {
      setPingingTarget(null)
    }
  }, [])

  const status = snapshot?.status
  const isRunning = status?.backendState === 'Running'
  const stateBadge = formatBackendState(status?.backendState ?? 'Stopped', t)
  const httpsCertsReady =
    status?.self?.httpsCertsEnabled === true || (status?.self?.certDomains?.length ?? 0) > 0
  const httpsSetupUrl =
    status?.expose?.httpsSetupUrl ||
    status?.self?.httpsSetupUrl ||
    snapshot?.httpsSetupUrl ||
    'https://login.tailscale.com/admin/dns'
  const showHttpsGuide = isRunning && !httpsCertsReady
  const savedConnections = Array.isArray(snapshot?.savedConnections) ? snapshot.savedConnections : []
  const activeTunnels = Array.isArray(status?.tunnels) ? status.tunnels : []
  const peers = Array.isArray(status?.peers) ? status.peers : []
  const dshPeers = peers.filter((p) => p.isDshCandidate)
  const hiddenOtherPeersCount = peers.length - dshPeers.length
  const visiblePeers = showAllPeers ? peers : dshPeers
  const recentLogs = Array.isArray(snapshot?.recentLogs) ? snapshot.recentLogs : []

  return (
    <div className="dsh-ts-root">
      <header className="dsh-ts-header">
        <div className="dsh-ts-title-row">
          <h2 className="dsh-ts-title">{t('title')}</h2>
          <div className="dsh-ts-badges">
            <span className="dsh-ts-badge dsh-ts-badge-accent">{t('badgeUserspace')}</span>
            <span className={stateBadge.cls}>
              <span className="dsh-ts-dot" />
              {stateBadge.label}
            </span>
          </div>
        </div>
        <p className="dsh-ts-subtitle">{t('subtitle')}</p>
      </header>

      {snapshot && !snapshot.binaryAvailable && (
        <div className="dsh-ts-notice" role="alert">
          <strong>{t('binaryMissingTitle')}</strong>
          <div>{t('binaryMissingHint')}</div>
          {snapshot.binaryPath && <code className="dsh-ts-code">{snapshot.binaryPath}</code>}
        </div>
      )}

      {error && (
        <div className="dsh-ts-error" role="alert">
          {error}
        </div>
      )}

      {/* Card 1: Saved LAN / Existing-P2P Direct Connections (works with or without embedded tsnet login) */}
      <section className="dsh-ts-card">
        <div className="dsh-ts-card-header">
          <div>
            <h3 className="dsh-ts-card-title">{t('savedSection')}</h3>
            <p className="dsh-ts-card-desc">{t('savedDesc')}</p>
          </div>
          {!showConnForm && (
            <button
              type="button"
              className="dsh-ts-btn dsh-ts-btn-primary"
              disabled={busy}
              onClick={openNewConnectionForm}
            >
              + {t('addConnectionButton')}
            </button>
          )}
        </div>

        {showConnForm && (
          <div className="dsh-ts-form-panel">
            <strong>{editingConnId ? t('editConnectionTitle') : t('newConnectionTitle')}</strong>
            <div className="dsh-ts-row">
              <label className="dsh-ts-field">
                <span className="dsh-ts-label">{t('connModeLabel')}</span>
                <select
                  className="dsh-ts-select"
                  value={connMode}
                  onChange={(e) => setConnMode(e.target.value as ConnectionMode)}
                >
                  <option value="direct">{t('connModeDirect')}</option>
                  <option value="tsnet">{t('connModeTsnet')}</option>
                </select>
              </label>
              <label className="dsh-ts-field">
                <span className="dsh-ts-label">{t('connNameLabel')}</span>
                <input
                  type="text"
                  className="dsh-ts-input"
                  value={connName}
                  placeholder={t('connNamePlaceholder')}
                  onChange={(e) => setConnName(e.target.value)}
                />
              </label>
            </div>

            <div className="dsh-ts-row">
              <label className="dsh-ts-field">
                <span className="dsh-ts-label">{t('connUrlLabel')}</span>
                <input
                  type="text"
                  className="dsh-ts-input"
                  value={connUrl}
                  placeholder={
                    connMode === 'direct'
                      ? t('connUrlPlaceholderDirect')
                      : t('connUrlPlaceholderTsnet')
                  }
                  onChange={(e) => setConnUrl(e.target.value)}
                />
              </label>
            </div>

            <div className="dsh-ts-row">
              <label className="dsh-ts-field">
                <span className="dsh-ts-label">{t('connPairingCodeLabel')}</span>
                <input
                  type="text"
                  className="dsh-ts-input"
                  value={connPairingCode}
                  placeholder={t('connPairingCodePlaceholder')}
                  onChange={(e) => setConnPairingCode(e.target.value)}
                />
                <span className="dsh-ts-hint">
                  {connMode === 'direct'
                    ? t('connPairingCodeRequiredHint')
                    : t('connPairingCodeOptionalHint')}
                </span>
              </label>
            </div>

            <div className="dsh-ts-row">
              <button
                type="button"
                className="dsh-ts-btn dsh-ts-btn-primary"
                disabled={
                  busy ||
                  !connName.trim() ||
                  !connUrl.trim() ||
                  (connMode === 'direct' && !connPairingCode.trim())
                }
                onClick={() => void handleSaveConnection()}
              >
                {t('saveConnectionButton')}
              </button>
              <button
                type="button"
                className="dsh-ts-btn"
                disabled={busy}
                onClick={() => {
                  setShowConnForm(false)
                  setEditingConnId(null)
                }}
              >
                {t('cancelButton')}
              </button>
            </div>
          </div>
        )}

        {savedConnections.length === 0 ? (
          <div className="dsh-ts-card-desc">{t('noSavedConnections')}</div>
        ) : (
          <div className="dsh-ts-list">
            {savedConnections.map((conn) => {
              const revealed = Boolean(revealedCodes[conn.id])
              const probe = testResults[conn.id]
              const isHttps = conn.targetUrl.startsWith('https://')
              const canOpen = conn.mode === 'direct' || isRunning
              return (
                <div key={conn.id} className="dsh-ts-list-item">
                  <div className="dsh-ts-item-main">
                    <div className="dsh-ts-item-title">
                      <span>{conn.name}</span>
                      <span
                        className={
                          conn.mode === 'direct'
                            ? 'dsh-ts-badge dsh-ts-badge-accent'
                            : 'dsh-ts-badge dsh-ts-badge-ok'
                        }
                      >
                        {conn.mode === 'direct' ? t('modeBadgeDirect') : t('modeBadgeTsnet')}
                      </span>
                      {!isHttps && (
                        <span className="dsh-ts-badge dsh-ts-badge-warn">
                          {t('httpPlainWarning')}
                        </span>
                      )}
                      {probe && (
                        <span
                          className={
                            probe.reachable
                              ? 'dsh-ts-badge dsh-ts-badge-ok'
                              : 'dsh-ts-badge dsh-ts-badge-warn'
                          }
                        >
                          {probe.reachable
                            ? `${t('testReachable')} (${probe.latencyMs.toFixed(0)}ms${probe.status ? `, HTTP ${probe.status}` : ''})`
                            : t('testUnreachable')}
                        </span>
                      )}
                    </div>
                    <div className="dsh-ts-item-sub">
                      <code className="dsh-ts-code">{conn.targetUrl}</code>
                    </div>
                    {conn.pairingCode && (
                      <div className="dsh-ts-row">
                        <span className="dsh-ts-hint">
                          {t('pairingCodeSaved')}:{' '}
                          <code className="dsh-ts-code">
                            {revealed ? conn.pairingCode : maskPairingCode(conn.pairingCode)}
                          </code>
                        </span>
                        <button
                          type="button"
                          className="dsh-ts-btn"
                          style={{ height: 24, padding: '0 8px' }}
                          onClick={() =>
                            setRevealedCodes((prev) => ({ ...prev, [conn.id]: !prev[conn.id] }))
                          }
                        >
                          {revealed ? t('hideCode') : t('showCode')}
                        </button>
                        <button
                          type="button"
                          className="dsh-ts-btn"
                          style={{ height: 24, padding: '0 8px' }}
                          onClick={() => void copyText(`code-${conn.id}`, conn.pairingCode)}
                        >
                          {copiedKey === `code-${conn.id}` ? t('copied') : t('copyCode')}
                        </button>
                      </div>
                    )}
                    {probe?.error && <div className="dsh-ts-error">{probe.error}</div>}
                  </div>
                  <div className="dsh-ts-row">
                    {conn.mode === 'direct' && (
                      <button
                        type="button"
                        className="dsh-ts-btn"
                        disabled={busy || testingConnId === conn.id}
                        onClick={() => void handleTestSavedConnection(conn)}
                      >
                        {testingConnId === conn.id ? t('testingButton') : t('testConnectionButton')}
                      </button>
                    )}
                    <button
                      type="button"
                      className="dsh-ts-btn dsh-ts-btn-primary"
                      disabled={busy || !canOpen}
                      onClick={() =>
                        void handleRequestRemoteControl({
                          name: conn.name,
                          mode: conn.mode,
                          targetUrl: conn.targetUrl,
                          pairingCode: conn.pairingCode || undefined,
                        })
                      }
                    >
                      申请远程控制
                    </button>
                    <button
                      type="button"
                      className="dsh-ts-btn"
                      disabled={busy || !canOpen}
                      onClick={() => void handleOpenSavedConnection(conn)}
                    >
                      {t('openConnectionButton')}
                    </button>
                    <button
                      type="button"
                      className="dsh-ts-btn"
                      disabled={busy}
                      onClick={() => openEditConnectionForm(conn)}
                    >
                      {t('editButton')}
                    </button>
                    <button
                      type="button"
                      className="dsh-ts-btn dsh-ts-btn-danger"
                      disabled={busy}
                      onClick={() => void handleDeleteConnection(conn.id)}
                    >
                      {t('deleteButton')}
                    </button>
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </section>

      {/* Card 2: Embedded tsnet Node & Click-to-Login */}
      <section className="dsh-ts-card">
        <div className="dsh-ts-card-header">
          <h3 className="dsh-ts-card-title">{t('nodeSection')}</h3>
          <div className="dsh-ts-row">
            <button
              type="button"
              className="dsh-ts-btn"
              disabled={busy}
              onClick={() => void loadStatus(false)}
            >
              {t('refreshButton')}
            </button>
            {status?.running && (
              <button
                type="button"
                className="dsh-ts-btn dsh-ts-btn-danger"
                disabled={busy}
                onClick={() => void handleLogout()}
              >
                {t('logoutButton')}
              </button>
            )}
          </div>
        </div>

        {!isRunning && (
          <>
            <div className="dsh-ts-row">
              <label className="dsh-ts-field">
                <span className="dsh-ts-label">{t('hostnameLabel')}</span>
                <input
                  type="text"
                  className="dsh-ts-input"
                  value={hostname}
                  placeholder={t('hostnamePlaceholder')}
                  onChange={(e) => setHostname(e.target.value)}
                />
              </label>
            </div>

            <div>
              <button
                type="button"
                className="dsh-ts-btn"
                onClick={() => setShowAdvanced((v) => !v)}
              >
                {showAdvanced ? '▾ ' : '▸ '}
                {t('advancedToggle')}
              </button>
            </div>

            {showAdvanced && (
              <div className="dsh-ts-row">
                <label className="dsh-ts-field">
                  <span className="dsh-ts-label">{t('controlUrlLabel')}</span>
                  <input
                    type="text"
                    className="dsh-ts-input"
                    value={controlUrl}
                    placeholder={t('controlUrlPlaceholder')}
                    onChange={(e) => setControlUrl(e.target.value)}
                  />
                </label>
                <label className="dsh-ts-field">
                  <span className="dsh-ts-label">{t('authKeyLabel')}</span>
                  <input
                    type="password"
                    className="dsh-ts-input"
                    value={authKey}
                    placeholder={t('authKeyPlaceholder')}
                    onChange={(e) => setAuthKey(e.target.value)}
                  />
                </label>
              </div>
            )}

            <div className="dsh-ts-row">
              <button
                type="button"
                className="dsh-ts-btn dsh-ts-btn-primary"
                disabled={busy || snapshot?.binaryAvailable === false}
                onClick={() => void handleLogin()}
              >
                {busy ? t('loggingIn') : t('loginButton')}
              </button>
            </div>
          </>
        )}

        {status?.authUrl && !isRunning && (
          <div className="dsh-ts-auth-box">
            <strong>{t('authReadyTitle')}</strong>
            <div className="dsh-ts-card-desc">{t('authReadyDesc')}</div>
            <code className="dsh-ts-code">{status.authUrl}</code>
            <div className="dsh-ts-row">
              <a
                className="dsh-ts-btn dsh-ts-btn-primary"
                href={status.authUrl}
                target="_blank"
                rel="noopener noreferrer"
                onClick={(e) => {
                  e.preventDefault()
                  void openExternalUrl(status.authUrl!)
                }}
              >
                {t('openLoginPage')}
              </a>
              <button
                type="button"
                className="dsh-ts-btn"
                onClick={() => void copyText('authUrl', status.authUrl!)}
              >
                {copiedKey === 'authUrl' ? t('copied') : t('copyUrl')}
              </button>
            </div>
          </div>
        )}

        {isRunning && status?.self && (
          <>
            <div className="dsh-ts-kv-grid">
              {status.self.loginName && (
                <div className="dsh-ts-kv">
                  <span className="dsh-ts-kv-key">{t('accountLabel')}</span>
                  <span className="dsh-ts-kv-val">{status.self.loginName}</span>
                </div>
              )}
              {status.self.tailnetName && (
                <div className="dsh-ts-kv">
                  <span className="dsh-ts-kv-key">{t('tailnetLabel')}</span>
                  <span className="dsh-ts-kv-val">{status.self.tailnetName}</span>
                </div>
              )}
              <div className="dsh-ts-kv">
                <span className="dsh-ts-kv-key">{t('dnsNameLabel')}</span>
                <span className="dsh-ts-kv-val">{status.self.dnsName || status.self.hostname}</span>
              </div>
              <div className="dsh-ts-kv">
                <span className="dsh-ts-kv-key">{t('ipsLabel')}</span>
                <span className="dsh-ts-kv-val">{(status.self.tailscaleIPs ?? []).join(', ')}</span>
              </div>
            </div>
            <div className="dsh-ts-badges">
              <span
                className={
                  httpsCertsReady
                    ? 'dsh-ts-badge dsh-ts-badge-ok'
                    : 'dsh-ts-badge dsh-ts-badge-warn'
                }
              >
                {httpsCertsReady ? t('httpsCertReady') : t('httpsCertMissing')}
              </span>
            </div>
          </>
        )}

        {/* Guided Web Setup Callout when Tailscale HTTPS Certificates are not yet enabled */}
        {showHttpsGuide && (
          <div className="dsh-ts-https-guide" role="status">
            <div className="dsh-ts-https-guide-head">
              <strong>{t('httpsGuideTitle')}</strong>
              <span className="dsh-ts-badge dsh-ts-badge-ok">{t('badgeFreeFeature')}</span>
            </div>
            <div>{t('httpsGuideDesc')}</div>
            <ol className="dsh-ts-guide-steps">
              <li>{t('httpsGuideStep1')}</li>
              <li>{t('httpsGuideStep2')}</li>
              <li>{t('httpsGuideStep3')}</li>
              <li>{t('httpsGuideStep4')}</li>
            </ol>
            <div className="dsh-ts-row">
              <a
                className="dsh-ts-btn dsh-ts-btn-primary"
                href={httpsSetupUrl}
                target="_blank"
                rel="noopener noreferrer"
                onClick={(e) => {
                  e.preventDefault()
                  void openExternalUrl(httpsSetupUrl)
                }}
              >
                {t('httpsGuideOpenWeb')}
              </a>
              <button
                type="button"
                className="dsh-ts-btn"
                disabled={busy}
                onClick={() => void handleRecheckHttps()}
              >
                {status?.expose.active && !status.expose.httpsEnabled
                  ? t('httpsGuideUpgrade')
                  : t('httpsGuideRecheck')}
              </button>
            </div>
          </div>
        )}
      </section>

      {/* Card 3: Server Mode (Expose Local DSH over tsnet HTTPS) */}
      <section className="dsh-ts-card">
        <div className="dsh-ts-card-header">
          <div>
            <h3 className="dsh-ts-card-title">{t('serverSection')}</h3>
            <p className="dsh-ts-card-desc">{t('serverDesc')}</p>
          </div>
          <button
            type="button"
            className={
              status?.expose.active ? 'dsh-ts-btn dsh-ts-btn-danger' : 'dsh-ts-btn dsh-ts-btn-primary'
            }
            disabled={
              busy ||
              !isRunning ||
              (!status?.expose.active && !snapshot?.remoteControlOrigin && !snapshot?.localDshOrigin)
            }
            onClick={() => void handleToggleExpose()}
          >
            {status?.expose.active ? t('exposeStop') : t('exposeStart')}
          </button>
        </div>

        <label className="dsh-ts-checkbox">
          <input
            type="checkbox"
            checked={preferHttps}
            disabled={status?.expose.active}
            onChange={(e) => setPreferHttps(e.target.checked)}
          />
          <span>{t('preferHttpsLabel')}</span>
        </label>

        <div className="dsh-ts-row">
          <label className="dsh-ts-field">
            <span className="dsh-ts-label">{t('serverPairingCodeLabel')}</span>
            <input
              type="text"
              className="dsh-ts-input"
              value={serverPairingCode}
              disabled={status?.expose.active}
              placeholder={t('serverPairingCodePlaceholder')}
              onChange={(e) => setServerPairingCode(e.target.value)}
            />
          </label>
          {!status?.expose.active && (
            <button
              type="button"
              className="dsh-ts-btn"
              style={{ alignSelf: 'flex-end' }}
              onClick={() => setServerPairingCode(generateRandomPairingCode())}
            >
              {t('generateCodeButton')}
            </button>
          )}
          {serverPairingCode.trim() && (
            <button
              type="button"
              className="dsh-ts-btn"
              style={{ alignSelf: 'flex-end' }}
              onClick={() => void copyText('serverCode', serverPairingCode.trim())}
            >
              {copiedKey === 'serverCode' ? t('copied') : t('copyCode')}
            </button>
          )}
        </div>

        {snapshot?.localDshOrigin || snapshot?.remoteControlOrigin ? (
          <div className="dsh-ts-item-sub">
            {t('localTargetLabel')}:{' '}
            <code className="dsh-ts-code">
              {snapshot.localDshOrigin ?? `${snapshot.remoteControlOrigin} (远程控制服务)`}
            </code>
          </div>
        ) : (
          <div className="dsh-ts-notice">{t('localTargetUnavailable')}</div>
        )}

        {/* Incoming Remote Control Requests & Authorized Controllers on THIS machine */}
        {(rc?.incomingRequests.length ?? 0) > 0 && (
          <div className="dsh-ts-list">
            {rc!.incomingRequests.map((req) => (
              <div key={req.requestId} className="dsh-ts-https-guide">
                <div className="dsh-ts-card-header">
                  <div>
                    <strong>待审批远程控制请求：{req.clientName}</strong>
                    <div className="dsh-ts-hint">
                      {req.clientHost} · {req.clientOs} · 核对码 <code>{req.verificationCode}</code>
                    </div>
                  </div>
                  <div className="dsh-ts-row">
                    <button
                      type="button"
                      className="dsh-ts-btn dsh-ts-btn-primary"
                      disabled={busy}
                      onClick={() => void handleDecideIncoming(req.requestId, true)}
                    >
                      允许控制
                    </button>
                    <button
                      type="button"
                      className="dsh-ts-btn dsh-ts-btn-danger"
                      disabled={busy}
                      onClick={() => void handleDecideIncoming(req.requestId, false)}
                    >
                      拒绝
                    </button>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}

        {(rc?.authorizedControllers.length ?? 0) > 0 && (
          <div>
            <div className="dsh-ts-label" style={{ marginBottom: 6 }}>
              已授权控制本机的设备 ({rc!.authorizedControllers.length})
            </div>
            <div className="dsh-ts-list">
              {rc!.authorizedControllers.map((g) => (
                <div key={g.id} className="dsh-ts-list-item">
                  <div className="dsh-ts-item-main">
                    <div className="dsh-ts-item-title">
                      <span>{g.clientName}</span>
                      <span className="dsh-ts-badge dsh-ts-badge-ok">已授权</span>
                    </div>
                    <div className="dsh-ts-item-sub">
                      {g.clientHost} · {g.clientOs}
                    </div>
                  </div>
                  <button
                    type="button"
                    className="dsh-ts-btn dsh-ts-btn-danger"
                    disabled={busy}
                    onClick={() => void handleRevokeGrant(g.id)}
                  >
                    撤销授权
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}

        {status?.expose.httpsNotice && (
          <div className="dsh-ts-notice">
            <div>{status.expose.httpsNotice}</div>
            {!status.expose.httpsEnabled && (
              <div className="dsh-ts-row" style={{ marginTop: 8 }}>
                <a
                  className="dsh-ts-btn dsh-ts-btn-primary"
                  href={httpsSetupUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  onClick={(e) => {
                    e.preventDefault()
                    void openExternalUrl(httpsSetupUrl)
                  }}
                >
                  {t('httpsGuideOpenWeb')}
                </a>
                <button
                  type="button"
                  className="dsh-ts-btn"
                  disabled={busy}
                  onClick={() => void handleRecheckHttps()}
                >
                  {t('httpsGuideUpgrade')}
                </button>
              </div>
            )}
          </div>
        )}

        {status?.expose.active && status.expose.publicUrl && (
          <div className="dsh-ts-row">
            <span className="dsh-ts-label">{t('exposedUrlLabel')}:</span>
            <code className="dsh-ts-code">{status.expose.publicUrl}</code>
            {status.expose.pairingCodeRequired && (
              <span className="dsh-ts-badge dsh-ts-badge-ok">{t('pairingProtectedBadge')}</span>
            )}
            <button
              type="button"
              className="dsh-ts-btn"
              onClick={() => void copyText('exposeUrl', status.expose.publicUrl!)}
            >
              {copiedKey === 'exposeUrl' ? t('copied') : t('copyUrl')}
            </button>
          </div>
        )}
      </section>

      {/* Card 4: Client Mode (Quick tsnet P2P Connect & Peer Discovery) */}
      <section className="dsh-ts-card">
        <div>
          <h3 className="dsh-ts-card-title">{t('clientSection')}</h3>
          <p className="dsh-ts-card-desc">{t('clientDesc')}</p>
        </div>

        <div className="dsh-ts-row">
          <input
            type="text"
            className="dsh-ts-input"
            style={{ flex: 1 }}
            value={manualTarget}
            placeholder={t('manualTargetPlaceholder')}
            disabled={!isRunning || busy}
            onChange={(e) => setManualTarget(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && manualTarget.trim()) {
                void handleConnect(manualTarget)
              }
            }}
          />
          <button
            type="button"
            className="dsh-ts-btn dsh-ts-btn-primary"
            disabled={!isRunning || busy || !manualTarget.trim()}
            onClick={() => void handleConnect(manualTarget)}
          >
            {t('connectButton')}
          </button>
        </div>

        <div>
          <div className="dsh-ts-label" style={{ marginBottom: 6 }}>
            {t('activeTunnelsTitle')}
          </div>
          {!activeTunnels.length ? (
            <div className="dsh-ts-card-desc">{t('noTunnels')}</div>
          ) : (
            <div className="dsh-ts-list">
              {activeTunnels.map((tun) => (
                <div key={tun.id} className="dsh-ts-list-item">
                  <div className="dsh-ts-item-main">
                    <div className="dsh-ts-item-title">
                      <code className="dsh-ts-code">{tun.localUrl}</code>
                      <span>→</span>
                      <span>{tun.targetUrl}</span>
                    </div>
                    {tun.lastError && <div className="dsh-ts-error">{tun.lastError}</div>}
                  </div>
                  <div className="dsh-ts-row">
                    <a
                      className="dsh-ts-btn dsh-ts-btn-primary"
                      href={tun.localUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      onClick={(e) => {
                        e.preventDefault()
                        void openExternalUrl(tun.localUrl)
                      }}
                    >
                      {t('openRemote')}
                    </a>
                    <button
                      type="button"
                      className="dsh-ts-btn"
                      onClick={() => void copyText(tun.id, tun.localUrl)}
                    >
                      {copiedKey === tun.id ? t('copied') : t('copyUrl')}
                    </button>
                    <button
                      type="button"
                      className="dsh-ts-btn dsh-ts-btn-danger"
                      disabled={busy}
                      onClick={() => void handleDisconnect(tun.id)}
                    >
                      {t('disconnectButton')}
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        {isRunning && (
          <div>
            <div className="dsh-ts-card-header" style={{ marginBottom: 6 }}>
              <span className="dsh-ts-label">
                {showAllPeers ? t('peersTitleAll') : t('peersTitle')} ({visiblePeers.length})
              </span>
              {hiddenOtherPeersCount > 0 && (
                <button
                  type="button"
                  className="dsh-ts-btn"
                  style={{ height: 24, padding: '0 8px' }}
                  onClick={() => setShowAllPeers((v) => !v)}
                >
                  {showAllPeers
                    ? t('showDshOnly')
                    : `${t('showAllPeers')} (${peers.length})`}
                </button>
              )}
            </div>
            {!visiblePeers.length ? (
              <div className="dsh-ts-card-desc">
                {t('noPeers')}
                {!showAllPeers && hiddenOtherPeersCount > 0
                  ? ` (${t('hiddenOtherPeersHint')}: ${hiddenOtherPeersCount})`
                  : ''}
              </div>
            ) : (
              <div className="dsh-ts-list">
                {visiblePeers.map((peer) => {
                  const ping = pingResults[peer.id]
                  const connectUrl = peer.httpsUrl || peer.httpUrl || ''
                  const peerIp = peer.tailscaleIPs?.[0] ?? ''
                  return (
                    <div key={peer.id} className="dsh-ts-list-item">
                      <div className="dsh-ts-item-main">
                        <div className="dsh-ts-item-title">
                          <span>{peer.hostname}</span>
                          {peer.isDshCandidate && (
                            <span className="dsh-ts-badge dsh-ts-badge-accent">
                              {t('peerDshTag')}
                            </span>
                          )}
                          <span
                            className={
                              peer.online ? 'dsh-ts-badge dsh-ts-badge-ok' : 'dsh-ts-badge'
                            }
                          >
                            <span className="dsh-ts-dot" />
                            {peer.online ? t('peerOnline') : t('peerOffline')}
                          </span>
                          {ping && !ping.error && (
                            <span
                              className={
                                ping.direct
                                  ? 'dsh-ts-badge dsh-ts-badge-ok'
                                  : 'dsh-ts-badge dsh-ts-badge-warn'
                              }
                            >
                              {ping.direct
                                ? `${t('pingDirect')} (${ping.latencyMs.toFixed(1)}ms)`
                                : `${t('pingRelay')} ${ping.derpRegionCode ?? ''} (${ping.latencyMs.toFixed(1)}ms)`}
                            </span>
                          )}
                        </div>
                        <div className="dsh-ts-item-sub">
                          {peer.dnsName || peerIp}
                          {peerIp ? ` · ${peerIp}` : ''}
                          {peer.os ? ` · ${peer.os}` : ''}
                        </div>
                        {ping?.error && <div className="dsh-ts-error">{ping.error}</div>}
                      </div>
                      <div className="dsh-ts-row">
                        <button
                          type="button"
                          className="dsh-ts-btn"
                          disabled={busy || !peer.online || pingingTarget === peer.id}
                          onClick={() => void handlePing(peer)}
                        >
                          {t('pingButton')}
                        </button>
                        {connectUrl && (
                          <>
                            <button
                              type="button"
                              className="dsh-ts-btn dsh-ts-btn-primary"
                              disabled={busy || !peer.online}
                              onClick={() =>
                                void handleRequestRemoteControl({
                                  name: peer.hostname,
                                  mode: 'tsnet',
                                  targetUrl: connectUrl,
                                })
                              }
                            >
                              申请远程控制
                            </button>
                            <button
                              type="button"
                              className="dsh-ts-btn"
                              disabled={busy || !peer.online}
                              onClick={() => void handleConnect(connectUrl)}
                            >
                              {t('connectButton')}
                            </button>
                          </>
                        )}
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        )}
      </section>

        {(rc?.remoteDevices.length ?? 0) > 0 && (
          <div>
            <div className="dsh-ts-card-header" style={{ marginBottom: 6 }}>
              <span className="dsh-ts-label">
                已接入的远程控制设备 ({rc!.remoteDevices.length})
              </span>
              <button type="button" className="dsh-ts-btn" style={{ height: 24 }} onClick={() => void refreshRcState()}>
                刷新列表
              </button>
            </div>
            <div className="dsh-ts-list">
              {rc!.remoteDevices.map((dev) => (
                <div key={dev.id} className="dsh-ts-list-item">
                  <div className="dsh-ts-item-main">
                    <div className="dsh-ts-item-title">
                      <span>{dev.name}</span>
                      <span
                        className={
                          dev.status === 'connected'
                            ? 'dsh-ts-badge dsh-ts-badge-ok'
                            : dev.status === 'pending-approval'
                              ? 'dsh-ts-badge dsh-ts-badge-warn'
                              : 'dsh-ts-badge'
                        }
                      >
                        {dev.status === 'connected'
                          ? '已授权控制'
                          : dev.status === 'pending-approval'
                            ? `等待审批 (${dev.verificationCode ?? ''})`
                            : dev.status}
                      </span>
                    </div>
                    <div className="dsh-ts-item-sub">
                      {dev.targetUrl} · {dev.os}
                    </div>
                  </div>
                  <div className="dsh-ts-row">
                    <button
                      type="button"
                      className="dsh-ts-btn dsh-ts-btn-danger"
                      disabled={busy}
                      onClick={() => void handleRemoveRemoteDevice(dev.id)}
                    >
                      移除
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Collapsible Sidecar Logs */}
      <section className="dsh-ts-card">
        <div className="dsh-ts-card-header">
          <button
            type="button"
            className="dsh-ts-btn"
            onClick={() => setShowLogs((v) => !v)}
          >
            {showLogs ? '▾ ' : '▸ '}
            {t('logsToggle')} ({recentLogs.length})
          </button>
        </div>
        {showLogs && (
          <div className="dsh-ts-logs">
            {!recentLogs.length
              ? t('noLogs')
              : recentLogs
                  .map((l) => `[${l.timestamp}] [${l.level.toUpperCase()}] ${l.message}`)
                  .join('\n')}
          </div>
        )}
      </section>
    </div>
  )
}
