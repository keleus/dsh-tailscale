import { Component, useCallback, useEffect, useState, type ReactNode } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {
  ConnectionMode,
  DeviceIconId,
  PeerInfo,
  PingResult,
  TailscaleApiSnapshot,
} from '../types.js'
import { tailscaleApi } from './api.js'
import { DeviceIcon, deviceIconLabel } from './DeviceIcons.js'
import { EditDeviceModal, type EditDeviceModalTarget } from './EditDeviceModal.js'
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

function generateRandomPairingCode(): string {
  // Generate an easy-to-type 8-digit numeric code formatted as XXXX-XXXX (unbiased rejection sampling)
  const limit = Math.floor(0x1_0000_0000 / 100_000_000) * 100_000_000
  const buf = new Uint32Array(1)
  let n = 0
  do {
    crypto.getRandomValues(buf)
    n = buf[0]!
  } while (n >= limit)
  const digits = String(n % 100_000_000).padStart(8, '0')
  return `${digits.slice(0, 4)}-${digits.slice(4)}`
}

function normalizedCodeLength(raw: string): number {
  return raw.replace(/[\s-]+/g, '').length
}

class PanelErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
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
            <button type="button" className="dsh-ts-btn" onClick={() => this.setState({ error: null })}>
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

  // LAN direct connect state
  const [lanTargetUrl, setLanTargetUrl] = useState('')
  const [lanPairingCode, setLanPairingCode] = useState('')

  // Quick tsnet connect & peer ping state
  const [manualTarget, setManualTarget] = useState('')
  const [manualCode, setManualCode] = useState('')
  const [copiedKey, setCopiedKey] = useState<string | null>(null)
  const [pingResults, setPingResults] = useState<Record<string, PingResult>>({})
  const [pingingTarget, setPingingTarget] = useState<string | null>(null)
  const [showAllPeers, setShowAllPeers] = useState(false)
  const [showServerAdvanced, setShowServerAdvanced] = useState(false)
  const [showClientAdvanced, setShowClientAdvanced] = useState(false)
  const [showLogs, setShowLogs] = useState(false)
  const [editDeviceTarget, setEditDeviceTarget] = useState<EditDeviceModalTarget | null>(null)

  const loadStatus = useCallback(async (syncInputs = false) => {
    try {
      const next = await tailscaleApi.getStatus()
      setSnapshot(next)
      if (syncInputs) {
        setHostname(next.config.hostname)
        setControlUrl(next.config.controlUrl)
        setPreferHttps(next.config.preferHttps)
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
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setAuthKey('')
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
      setServerPairingCode('')
      void refreshRcState()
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
      if (!enabled) setServerPairingCode('')
      void refreshRcState()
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
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }, [])

  const openExternalUrl = useCallback(async (url: string) => {
    const trimmed = url.trim()
    if (!trimmed.startsWith('https://')) return
    const isDesktop = 'dshDesktop' in globalThis

    // Inside DSH Desktop (Electron), always ask the Host to launch the OS default browser.
    if (isDesktop) {
      try {
        await tailscaleApi.openUrl(trimmed)
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
      }
      return
    }

    window.open(trimmed, '_blank', 'noopener,noreferrer')
  }, [])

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

  const handleSaveDeviceProfile = useCallback(
    async (patch: { name: string; icon: DeviceIconId }) => {
      if (!editDeviceTarget) return
      setBusy(true)
      setError(null)
      try {
        if (editDeviceTarget.kind === 'local') {
          const res = await tailscaleApi.updateLocalDeviceProfile(patch)
          setSnapshot(res.snapshot)
          setRcSnapshot(res.state)
        } else if (editDeviceTarget.deviceId) {
          const res = await tailscaleApi.updateRemoteDeviceProfile(editDeviceTarget.deviceId, patch)
          setRcSnapshot(res.state)
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
        throw err
      } finally {
        setBusy(false)
      }
    },
    [editDeviceTarget],
  )

  const handleDisconnect = useCallback(async (id: string) => {
    setBusy(true)
    setError(null)
    try {
      setRcSnapshot(await tailscaleApi.disconnectRemoteDevice(id))
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }, [])

  const handleToggleTailnetOutbound = useCallback(async (enabled: boolean) => {
    setBusy(true)
    setError(null)
    try {
      const next = await tailscaleApi.setTailnetOutbound(enabled)
      setSnapshot(next)
      void refreshRcState()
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
  const tailnetOutbound = snapshot?.config.tailnetOutbound ?? true
  const stateBadge = formatBackendState(status?.backendState ?? 'Stopped', t)
  const httpsCertsReady =
    status?.self?.httpsCertsEnabled === true || (status?.self?.certDomains?.length ?? 0) > 0
  const httpsSetupUrl =
    status?.expose?.httpsSetupUrl ||
    status?.self?.httpsSetupUrl ||
    snapshot?.httpsSetupUrl ||
    'https://login.tailscale.com/admin/dns'
  const showHttpsGuide = isRunning && !httpsCertsReady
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

      {/* Local Device Identity (Name & Icon customization) */}
      <section className="dsh-ts-card">
        <div className="dsh-ts-card-header">
          <div className="dsh-ts-device-id-row">
            <div className="dsh-ts-device-id-glyph">
              <DeviceIcon
                icon={rc?.deviceIcon ?? snapshot?.config.deviceIcon ?? 'auto'}
                os={rc?.os}
                name={rc?.deviceName ?? snapshot?.config.deviceName}
                size={20}
              />
            </div>
            <div>
              <h3 className="dsh-ts-card-title">
                本机设备：{rc?.deviceName ?? snapshot?.config.deviceName ?? '本机'}
              </h3>
              <p className="dsh-ts-card-desc">
                图标：{deviceIconLabel(rc?.deviceIcon ?? snapshot?.config.deviceIcon)} · 显示在左侧边栏并作为连接标识
              </p>
            </div>
          </div>
          <Button
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() =>
              setEditDeviceTarget({
                kind: 'local',
                name: rc?.deviceName ?? snapshot?.config.deviceName ?? '',
                icon: rc?.deviceIcon ?? snapshot?.config.deviceIcon ?? 'auto',
                os: rc?.os,
              })
            }
          >
            编辑本机
          </Button>
        </div>
      </section>

      {/* LAN Direct Card: zero-config 1-click URL + 8-digit pairing code (works without Tailscale) */}
      <section className="dsh-ts-card">
        <div className="dsh-ts-card-header">
          <div>
            <h3 className="dsh-ts-card-title">局域网直连（无需 Tailscale）</h3>
            <p className="dsh-ts-card-desc">
              被控端一键开启并自动生成内网加密地址与 8 位配对码；控制端填入地址与配对码即可申请连接，无需配置证书。
            </p>
          </div>
          <Button
            variant={snapshot?.config.directActive ? 'outline' : 'primary'}
            size="sm"
            disabled={busy}
            onClick={async () => {
              setBusy(true)
              setError(null)
              try {
                const next = await tailscaleApi.direct(!snapshot?.config.directActive)
                setSnapshot(next)
                void refreshRcState()
              } catch (err) {
                setError(err instanceof Error ? err.message : String(err))
              } finally {
                setBusy(false)
              }
            }}
          >
            {snapshot?.config.directActive ? '关闭局域网远控' : '开启局域网远控'}
          </Button>
        </div>

        {snapshot?.config.directActive && snapshot.config.directOrigin && (
          <div className="dsh-ts-auth-box">
            <div className="dsh-ts-row" style={{ justifyContent: 'space-between' }}>
              <div className="dsh-ts-row">
                <span className="dsh-ts-label">本机局域网地址</span>
                <code className="dsh-ts-code">{snapshot.config.directOrigin}</code>
              </div>
              <button
                type="button"
                className="dsh-ts-btn"
                onClick={() => void copyText('direct-url', snapshot.config.directOrigin!)}
              >
                {copiedKey === 'direct-url' ? '已复制' : '复制地址'}
              </button>
            </div>
            {snapshot.config.directPairingCode && (
              <div className="dsh-ts-row" style={{ justifyContent: 'space-between' }}>
                <div className="dsh-ts-row">
                  <span className="dsh-ts-label">配对码</span>
                  <code className="dsh-ts-code" style={{ fontSize: 14, fontWeight: 600, letterSpacing: 1 }}>
                    {snapshot.config.directPairingCode}
                  </code>
                </div>
                <button
                  type="button"
                  className="dsh-ts-btn"
                  onClick={() => void copyText('direct-code', snapshot.config.directPairingCode!)}
                >
                  {copiedKey === 'direct-code' ? '已复制' : '复制配对码'}
                </button>
              </div>
            )}
          </div>
        )}

        <div className="dsh-ts-row">
          <input
            type="text"
            className="dsh-ts-input"
            style={{ flex: 1, minWidth: 200 }}
            value={lanTargetUrl}
            placeholder="输入对方局域网地址，例如 https://192.168.1.50:54321"
            disabled={busy}
            onChange={(e) => setLanTargetUrl(e.target.value)}
          />
          <input
            type="text"
            inputMode="numeric"
            autoComplete="off"
            className="dsh-ts-input"
            style={{ maxWidth: 168 }}
            value={lanPairingCode}
            placeholder="8 位配对码"
            disabled={busy}
            onChange={(e) => setLanPairingCode(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && lanTargetUrl.trim() && lanPairingCode.trim()) {
                const target = lanTargetUrl.trim()
                const code = lanPairingCode.trim()
                void handleRequestRemoteControl({
                  name: target.replace(/^https?:\/\//i, ''),
                  mode: 'direct',
                  targetUrl: target,
                  pairingCode: code,
                }).then(() => setLanPairingCode(''))
              }
            }}
          />
          <Button
            variant="primary"
            size="sm"
            disabled={busy || !lanTargetUrl.trim() || normalizedCodeLength(lanPairingCode) < 8}
            onClick={() => {
              const target = lanTargetUrl.trim()
              const code = lanPairingCode.trim()
              void handleRequestRemoteControl({
                name: target.replace(/^https?:\/\//i, ''),
                mode: 'direct',
                targetUrl: target,
                pairingCode: code,
              }).then(() => setLanPairingCode(''))
            }}
          >
            申请连接
          </Button>
        </div>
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
              <button type="button" className="dsh-ts-btn" onClick={() => setShowAdvanced((v) => !v)}>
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

        {status?.authUrl?.startsWith('https://') && !isRunning && (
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
                  httpsCertsReady ? 'dsh-ts-badge dsh-ts-badge-ok' : 'dsh-ts-badge dsh-ts-badge-warn'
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
                {t('httpsGuideRecheck')}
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
          <Button
            variant={status?.expose.active ? 'outline' : 'primary'}
            size="sm"
            disabled={busy || !isRunning || (!status?.expose.active && !snapshot?.remoteControlOrigin)}
            onClick={() => void handleToggleExpose()}
          >
            {status?.expose.active ? t('exposeStop') : t('exposeStart')}
          </Button>
        </div>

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

        <div>
          <button
            type="button"
            className="dsh-ts-link-toggle"
            onClick={() => setShowServerAdvanced((v) => !v)}
          >
            {showServerAdvanced ? '▾ ' : '▸ '}
            高级选项（HTTPS / 可选配对码）
          </button>
        </div>

        {showServerAdvanced && (
          <div className="dsh-ts-form-panel">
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
                  inputMode="numeric"
                  autoComplete="off"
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
          </div>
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
                      {req.peerId} · {req.clientHost} · {req.clientOs} ·
                      仅在两端核对码一致时允许全部会话及工具审批 · 核对码 <code>{req.verificationCode}</code>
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
                      {g.peerId} · {g.clientHost} · {g.clientOs} · 永久有效，可随时撤销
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
                  {t('httpsGuideRecheck')}
                </button>
              </div>
            )}
          </div>
        )}
      </section>

      {/* Card 4: Client Mode (Tailscale Network Devices — 1-click Request Connection) */}
      <section className="dsh-ts-card">
        <div className="dsh-ts-card-header">
          <div>
            <h3 className="dsh-ts-card-title">{t('clientSection')}</h3>
            <p className="dsh-ts-card-desc">{t('clientDesc')}</p>
          </div>
        </div>

        <label className="dsh-ts-checkbox">
          <input
            type="checkbox"
            checked={tailnetOutbound}
            disabled={busy}
            onChange={(e) => void handleToggleTailnetOutbound(e.target.checked)}
          />
          <span>
            <strong>{t('tailnetOutboundLabel')}</strong>
            <div className="dsh-ts-hint">{t('tailnetOutboundDesc')}</div>
          </span>
        </label>

        {!tailnetOutbound && (
          <div className="dsh-ts-notice" role="status">
            {t('tailnetOutboundDisabledHint')}
          </div>
        )}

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
                  {showAllPeers ? t('showDshOnly') : `${t('showAllPeers')} (${peers.length})`}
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
                  const existingDev = rc?.remoteDevices.find(
                    (d) => d.mode === 'tsnet' && d.targetUrl === connectUrl,
                  )
                  const isConnected = existingDev?.status === 'connected'
                  const isPending = existingDev?.status === 'pending-approval'
                  const isPairedDisconnected = Boolean(existingDev?.hasGrant && !isConnected)
                  const peerIp = peer.tailscaleIPs?.[0] ?? ''

                  return (
                    <div key={peer.id} className="dsh-ts-list-item">
                      <div className="dsh-ts-item-main">
                        <div className="dsh-ts-item-title">
                          <span>{peer.hostname}</span>
                          <span className={peer.online ? 'dsh-ts-badge dsh-ts-badge-ok' : 'dsh-ts-badge'}>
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
                          {peer.os ? ` · ${peer.os}` : ''}
                        </div>
                        {ping?.error && <div className="dsh-ts-error">{ping.error}</div>}
                      </div>
                      <div className="dsh-ts-row">
                        {showClientAdvanced && (
                          <button
                            type="button"
                            className="dsh-ts-btn"
                            disabled={busy || !peer.online || !tailnetOutbound || pingingTarget === peer.id}
                            onClick={() => void handlePing(peer)}
                          >
                            {t('pingButton')}
                          </button>
                        )}
                        {connectUrl &&
                          (isConnected ? (
                            <span className="dsh-ts-badge dsh-ts-badge-ok">
                              <span className="dsh-ts-dot" />
                              已连接
                            </span>
                          ) : isPending ? (
                            <span className="dsh-ts-badge dsh-ts-badge-warn">
                              <span className="dsh-ts-dot" />
                              等待授权…
                            </span>
                          ) : (
                            <Button
                              variant={isPairedDisconnected ? 'outline' : 'primary'}
                              size="sm"
                              disabled={busy || !peer.online || !tailnetOutbound}
                              onClick={() =>
                                void handleRequestRemoteControl({
                                  name: peer.hostname,
                                  mode: 'tsnet',
                                  targetUrl: connectUrl,
                                })
                              }
                            >
                              {isPairedDisconnected ? '重新连接' : '申请连接'}
                            </Button>
                          ))}
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        )}

        <div>
          <button
            type="button"
            className="dsh-ts-link-toggle"
            onClick={() => setShowClientAdvanced((v) => !v)}
          >
            {showClientAdvanced ? '▾ ' : '▸ '}
            高级选项（手动输入地址 / 配对码 / Ping 诊断）
          </button>
        </div>

        {showClientAdvanced && (
          <div className="dsh-ts-form-panel">
            <div className="dsh-ts-row">
              <input
                type="text"
                className="dsh-ts-input"
                style={{ flex: 1 }}
                value={manualTarget}
                placeholder={t('manualTargetPlaceholder')}
                disabled={!isRunning || !tailnetOutbound || busy}
                onChange={(e) => setManualTarget(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && manualTarget.trim()) {
                    const target = manualTarget.trim()
                    const code = manualCode.trim() || undefined
                    void handleRequestRemoteControl({
                      name: target,
                      targetUrl: target,
                      mode: 'tsnet',
                      pairingCode: code,
                    }).then(() => setManualCode(''))
                  }
                }}
              />
              <input
                type="text"
                inputMode="numeric"
                autoComplete="off"
                className="dsh-ts-input"
                style={{ maxWidth: 180 }}
                placeholder="8 位配对码（可选）"
                id="dsh-ts-manual-pair"
                value={manualCode}
                onChange={(e) => setManualCode(e.target.value)}
              />
              <Button
                variant="primary"
                size="sm"
                disabled={!isRunning || !tailnetOutbound || busy || !manualTarget.trim()}
                onClick={() => {
                  const target = manualTarget.trim()
                  const code = manualCode.trim() || undefined
                  void handleRequestRemoteControl({
                    name: target,
                    targetUrl: target,
                    mode: 'tsnet',
                    pairingCode: code,
                  }).then(() => setManualCode(''))
                }}
              >
                {t('connectButton')}
              </Button>
            </div>
          </div>
        )}
      </section>

      {(rc?.remoteDevices.length ?? 0) > 0 && (
        <div>
          <div className="dsh-ts-card-header" style={{ marginBottom: 6 }}>
            <span className="dsh-ts-label">已接入的远程控制设备 ({rc!.remoteDevices.length})</span>
            <button
              type="button"
              className="dsh-ts-btn"
              style={{ height: 24 }}
              onClick={() => void refreshRcState()}
            >
              刷新列表
            </button>
          </div>
          <div className="dsh-ts-list">
            {rc!.remoteDevices.map((dev) => (
              <div key={dev.id} className="dsh-ts-list-item">
                <div className="dsh-ts-item-main">
                  <div className="dsh-ts-item-title">
                    <DeviceIcon icon={dev.icon} os={dev.os} name={dev.name} size={15} />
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
                          : dev.hasGrant
                            ? dev.reconnecting
                              ? '正在重连'
                              : '已断开，保留配对'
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
                    className="dsh-ts-btn"
                    disabled={busy}
                    onClick={() =>
                      setEditDeviceTarget({
                        kind: 'remote',
                        deviceId: dev.id,
                        url: dev.targetUrl,
                        name: dev.name,
                        icon: dev.icon ?? 'auto',
                        os: dev.os,
                      })
                    }
                  >
                    编辑
                  </button>
                  {dev.hasGrant && dev.status === 'disconnected' && !dev.reconnecting ? (
                    <button
                      type="button"
                      className="dsh-ts-btn"
                      disabled={busy}
                      onClick={() =>
                        void handleRequestRemoteControl({
                          name: dev.name,
                          mode: dev.mode,
                          targetUrl: dev.targetUrl,
                        })
                      }
                    >
                      重新连接
                    </button>
                  ) : (
                    (dev.hasGrant || dev.status === 'pending-approval') && (
                      <button
                        type="button"
                        className="dsh-ts-btn"
                        disabled={busy}
                        onClick={() => void handleDisconnect(dev.id)}
                      >
                        {dev.hasGrant ? '断开（保留配对）' : '撤回申请'}
                      </button>
                    )
                  )}
                  <button
                    type="button"
                    className="dsh-ts-btn dsh-ts-btn-danger"
                    disabled={busy}
                    onClick={() => void handleRemoveRemoteDevice(dev.id)}
                  >
                    {dev.hasGrant ? '解除配对' : '移除'}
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
          <button type="button" className="dsh-ts-btn" onClick={() => setShowLogs((v) => !v)}>
            {showLogs ? '▾ ' : '▸ '}
            {t('logsToggle')} ({recentLogs.length})
          </button>
        </div>
        {showLogs && (
          <div className="dsh-ts-logs">
            {!recentLogs.length
              ? t('noLogs')
              : recentLogs.map((l) => `[${l.timestamp}] [${l.level.toUpperCase()}] ${l.message}`).join('\n')}
          </div>
        )}
      </section>

      <EditDeviceModal
        target={editDeviceTarget}
        busy={busy}
        onClose={() => setEditDeviceTarget(null)}
        onSave={handleSaveDeviceProfile}
        onRemove={
          editDeviceTarget?.kind === 'remote' && editDeviceTarget.deviceId
            ? () => handleRemoveRemoteDevice(editDeviceTarget.deviceId!)
            : undefined
        }
      />
    </div>
  )
}
