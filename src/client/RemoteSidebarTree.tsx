import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  IconChevronRightOutlineRegular,
  IconEditOutlineRegular,
  IconFolderCloseRegular,
  IconFolderOpenRegular,
  IconNewChatOutlineRegular,
  IconRefreshOutlineRegular,
  IconTriangleRightFillRegular,
  StateDot,
  Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { ConnectedRemoteDevice, DeviceIconId, RemoteProjectNode } from '../types.js'
import { tailscaleApi } from './api.js'
import { DeviceIcon } from './DeviceIcons.js'
import { EditDeviceModal, type EditDeviceModalTarget } from './EditDeviceModal.js'
import {
  openLocalSession,
  refreshRcState,
  returnToLocalConversation,
  selectRemoteSession,
  setRcSnapshot,
  useRemoteControlStore,
} from './remote-store.js'

const MAX_VISIBLE_SESSIONS = 5

function UnassignedFolderIcon() {
  return (
    <svg
      viewBox="0 0 16 16"
      width="15"
      height="15"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.35"
      strokeDasharray="2 1.6"
      aria-hidden="true"
    >
      <path d="M2 4.5A1.5 1.5 0 0 1 3.5 3h2.6l1.3 1.4H12.5A1.5 1.5 0 0 1 14 5.9v5.6a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 11.5v-7Z" />
    </svg>
  )
}

function formatShortTime(ts: number): string {
  if (!ts || !Number.isFinite(ts)) return ''
  const diff = Math.max(0, Date.now() - ts)
  const mins = Math.floor(diff / 60_000)
  if (mins < 1) return '刚刚'
  if (mins < 60) return `${mins}分钟`
  const hours = Math.floor(mins / 60)
  if (hours < 24) return `${hours}小时`
  const days = Math.floor(hours / 24)
  if (days < 30) return `${days}天`
  const d = new Date(ts)
  return `${d.getMonth() + 1}/${d.getDate()}`
}

interface PortalHosts {
  listArea: HTMLElement
  localHeaderHost: HTMLDivElement
  localScratchHost: HTMLDivElement
  remoteListHost: HTMLDivElement
}

function findSidebarListArea(anchor: HTMLElement | null): HTMLElement | null {
  if (typeof document === 'undefined') return null
  if (anchor) {
    // Walk up from footer action anchor to the enclosing sidebar column so drawers/multiple columns stay scoped.
    let node: HTMLElement | null = anchor.parentElement
    while (node && node !== document.body) {
      const candidate = node.querySelector<HTMLElement>('[data-sidebar-list-area]')
      if (candidate) return candidate
      node = node.parentElement
    }
  }
  return document.querySelector<HTMLElement>('[data-sidebar-list-area]')
}

export interface RemoteSidebarTreeProps {
  wide: boolean
}

export function RemoteSidebarTree({ wide }: RemoteSidebarTreeProps) {
  const { rc, active } = useRemoteControlStore()
  const anchorRef = useRef<HTMLSpanElement | null>(null)
  const [hosts, setHosts] = useState<PortalHosts | null>(null)
  const [localCollapsed, setLocalCollapsed] = useState(false)
  const [collapsedDevices, setCollapsedDevices] = useState<Record<string, boolean>>({})
  const [collapsedProjects, setCollapsedProjects] = useState<Record<string, boolean>>({})
  const [expandedLists, setExpandedLists] = useState<Record<string, boolean>>({})
  const [busyDevice, setBusyDevice] = useState<string | null>(null)
  const [creatingLocalScratch, setCreatingLocalScratch] = useState(false)
  const [editTarget, setEditTarget] = useState<EditDeviceModalTarget | null>(null)
  const [savingEdit, setSavingEdit] = useState(false)

  const devices = rc?.remoteDevices ?? []
  const incomingCount = rc?.incomingRequests.length ?? 0
  const hasRemoteDevices = devices.length > 0

  // Attach cleanly into the native WorkspaceBrowser scrollable `[data-sidebar-list-area]`
  // so local "无项目" (isolated scratch sessions) + local/remote device accordion share ONE unified list.
  useEffect(() => {
    if (!wide || typeof document === 'undefined') {
      setHosts(null)
      return
    }

    let attached: PortalHosts | null = null
    let observer: MutationObserver | null = null

    const detach = () => {
      if (!attached) return
      attached.localHeaderHost.remove()
      attached.localScratchHost.remove()
      attached.remoteListHost.remove()
      attached.listArea.classList.remove('dsh-ts-unified-list', 'dsh-ts-local-collapsed')
      attached = null
      setHosts(null)
    }

    const ensureOrder = (hosts: PortalHosts) => {
      const { listArea, localHeaderHost, localScratchHost, remoteListHost } = hosts
      if (listArea.firstElementChild !== localHeaderHost) {
        listArea.prepend(localHeaderHost)
      }
      if (localHeaderHost.nextElementSibling !== localScratchHost) {
        localHeaderHost.after(localScratchHost)
      }
      if (listArea.lastElementChild !== remoteListHost) {
        listArea.append(remoteListHost)
      }
    }

    const ensureAttached = () => {
      const listArea = findSidebarListArea(anchorRef.current)
      if (!listArea) {
        if (attached) detach()
        return
      }
      if (attached && attached.listArea === listArea && listArea.contains(attached.localScratchHost)) {
        ensureOrder(attached)
        return
      }
      if (attached) detach()

      const localHeaderHost = document.createElement('div')
      localHeaderHost.setAttribute('data-dsh-ts-local-header', '')
      const localScratchHost = document.createElement('div')
      localScratchHost.setAttribute('data-dsh-ts-local-scratch', '')
      const remoteListHost = document.createElement('div')
      remoteListHost.setAttribute('data-dsh-ts-remote-list', '')

      listArea.classList.add('dsh-ts-unified-list')
      listArea.prepend(localScratchHost)
      listArea.prepend(localHeaderHost)
      listArea.append(remoteListHost)

      attached = { listArea, localHeaderHost, localScratchHost, remoteListHost }
      ensureOrder(attached)
      setHosts(attached)
    }

    ensureAttached()
    observer = new MutationObserver(() => {
      ensureAttached()
    })
    const sidebarRoot = anchorRef.current?.closest('[data-slot="sidebar"]') ?? document.body
    observer.observe(sidebarRoot, { childList: true, subtree: true })

    return () => {
      observer?.disconnect()
      detach()
    }
  }, [wide])

  // Sync local device collapse class onto `[data-sidebar-list-area]` without touching WorkspaceBrowser's React children
  useEffect(() => {
    if (!hosts) return
    hosts.listArea.classList.toggle('dsh-ts-local-collapsed', hasRemoteDevices && localCollapsed)
  }, [hosts, hasRemoteDevices, localCollapsed])

  const handleRefreshOrConnect = useCallback(async (device: ConnectedRemoteDevice) => {
    setBusyDevice(device.id)
    try {
      if (device.status === 'connected' || device.hasGrant) {
        const res = await tailscaleApi.refreshRemoteDevice(device.id)
        setRcSnapshot(res.state)
      } else {
        const res = await tailscaleApi.connectRemoteDevice({
          id: device.id,
          name: device.name,
          mode: device.mode,
          targetUrl: device.targetUrl,
        })
        setRcSnapshot(res.state)
      }
    } catch {
      void refreshRcState()
    } finally {
      setBusyDevice(null)
    }
  }, [])

  const handleNewLocalScratchSession = useCallback(async () => {
    if (creatingLocalScratch) return
    setCreatingLocalScratch(true)
    try {
      const res = await tailscaleApi.createLocalScratchSession()
      openLocalSession(res.sessionId)
    } catch {
      // ignore — Host may not expose sessionController in test environments
    } finally {
      setCreatingLocalScratch(false)
    }
  }, [creatingLocalScratch])

  const handleNewSession = useCallback(async (device: ConnectedRemoteDevice, project: RemoteProjectNode) => {
    setBusyDevice(device.id)
    try {
      // Unassigned ("无项目") passes neither workspaceId nor cwd so the Host allocates
      // a fresh isolated per-session subdirectory under `<baseDir>/scratch/`.
      const res = await tailscaleApi.createRemoteSession(
        device.id,
        project.isUnassigned ? undefined : project.workspaceId,
        undefined,
      )
      setRcSnapshot(res.state)
      selectRemoteSession({
        deviceId: device.id,
        sessionId: res.sessionId,
        projectTitle: project.title,
      })
    } catch {
      void refreshRcState()
    } finally {
      setBusyDevice(null)
    }
  }, [])

  const handleSaveDeviceEdit = useCallback(
    async (patch: { name: string; icon: DeviceIconId }) => {
      if (!editTarget) return
      setSavingEdit(true)
      try {
        if (editTarget.kind === 'local') {
          const res = await tailscaleApi.updateLocalDeviceProfile(patch)
          setRcSnapshot(res.state)
        } else if (editTarget.deviceId) {
          const res = await tailscaleApi.updateRemoteDeviceProfile(editTarget.deviceId, patch)
          setRcSnapshot(res.state)
        }
      } finally {
        setSavingEdit(false)
      }
    },
    [editTarget],
  )

  const handleRemoveEditedDevice = useCallback(async () => {
    if (!editTarget || editTarget.kind !== 'remote' || !editTarget.deviceId) return
    setSavingEdit(true)
    try {
      const state = await tailscaleApi.removeRemoteDevice(editTarget.deviceId)
      setRcSnapshot(state)
    } finally {
      setSavingEdit(false)
    }
  }, [editTarget])

  // Collapsed 56px rail: show compact remote indicator only when attention is needed
  if (!wide) {
    if (!hasRemoteDevices && incomingCount === 0) return null
    const totalPending = devices.reduce(
      (sum, d) =>
        sum +
        (d.tree?.projects.reduce(
          (pSum, p) =>
            pSum + p.sessions.reduce((sSum, s) => sSum + s.pendingApprovals + s.pendingQuestions, 0),
          0,
        ) ?? 0),
      incomingCount,
    )
    if (totalPending === 0) return null
    return (
      <div className="dsh-ts-sb-rail">
        <Tooltip label={`远程设备 (${devices.length})`} side="right">
          <button
            type="button"
            className="dsh-ts-sb-rail-btn"
            aria-label={`远程设备 (${devices.length})`}
            onClick={() => {
              const first = devices.find((d) => d.status === 'connected')
              const firstSession = first?.tree?.projects.flatMap((p) => p.sessions)[0]
              if (first && firstSession) {
                selectRemoteSession({ deviceId: first.id, sessionId: firstSession.sessionId })
              }
            }}
          >
            <DeviceIcon icon="server" size={16} />
            <span className="dsh-ts-sb-rail-dot" />
          </button>
        </Tooltip>
      </div>
    )
  }

  const localDeviceName = rc?.deviceName || '本机'
  const localDeviceIcon = rc?.deviceIcon || 'auto'
  const localOs = rc?.os || 'darwin'
  const isLocalActive = active === null

  const localHeaderNode = (
    <div className="dsh-ts-dev-group">
      <div className="dsh-ts-dev-row">
        <button
          type="button"
          className="dsh-ts-dev-toggle"
          aria-expanded={!localCollapsed}
          onClick={() => {
            if (!isLocalActive && localCollapsed) {
              setLocalCollapsed(false)
              returnToLocalConversation()
            } else {
              setLocalCollapsed((v) => !v)
            }
          }}
        >
          <DeviceIcon icon={localDeviceIcon} os={localOs} name={localDeviceName} size={15} />
          <span className="dsh-ts-dev-name">{localDeviceName}</span>
          <span className={`dsh-ts-dev-chevron ${!localCollapsed ? 'dsh-ts-dev-chevron-open' : ''}`}>
            <IconChevronRightOutlineRegular size={13} />
          </span>
        </button>
        <div className="dsh-ts-dev-trailing">
          <Tooltip label="编辑本机名称与图标" side="top" portal>
            <button
              type="button"
              className="dsh-ts-sb-icon-btn dsh-ts-dev-hover-action"
              aria-label="编辑本机名称与图标"
              onClick={(e) => {
                e.stopPropagation()
                setEditTarget({
                  kind: 'local',
                  name: localDeviceName,
                  icon: localDeviceIcon,
                  os: localOs,
                })
              }}
            >
              <IconEditOutlineRegular size={13} />
            </button>
          </Tooltip>
        </div>
      </div>
    </div>
  )

  const remoteListNode = (
    <div className="dsh-ts-dev-list" aria-label="远程设备列表">
      {devices.map((device) => {
        const isCollapsed = Boolean(collapsedDevices[device.id])
        const projects = device.tree?.projects ?? []
        const isBusy = busyDevice === device.id
        const dotClass =
          device.status === 'connected'
            ? 'dsh-ts-dev-dot dsh-ts-dev-dot-ok'
            : device.status === 'pending-approval' || device.reconnecting
              ? 'dsh-ts-dev-dot dsh-ts-dev-dot-warn'
              : 'dsh-ts-dev-dot dsh-ts-dev-dot-idle'
        const statusText =
          device.status === 'connected'
            ? ''
            : device.status === 'pending-approval'
              ? '待授权'
              : device.reconnecting
                ? '重连中'
                : device.status === 'rejected'
                  ? '已拒绝'
                  : '未连接'

        return (
          <div key={device.id} className="dsh-ts-dev-group dsh-ts-dev-group-sep">
            <div className="dsh-ts-dev-row">
              <button
                type="button"
                className="dsh-ts-dev-toggle"
                aria-expanded={!isCollapsed}
                onClick={() => setCollapsedDevices((prev) => ({ ...prev, [device.id]: !prev[device.id] }))}
              >
                <DeviceIcon icon={device.icon} os={device.os} name={device.name} size={15} />
                <span className="dsh-ts-dev-name">{device.name}</span>
                <span className={`dsh-ts-dev-chevron ${!isCollapsed ? 'dsh-ts-dev-chevron-open' : ''}`}>
                  <IconChevronRightOutlineRegular size={13} />
                </span>
              </button>

              <div className="dsh-ts-dev-trailing">
                <Tooltip label="编辑设备名称与图标" side="top" portal>
                  <button
                    type="button"
                    className="dsh-ts-sb-icon-btn dsh-ts-dev-hover-action"
                    aria-label="编辑设备名称与图标"
                    onClick={(e) => {
                      e.stopPropagation()
                      setEditTarget({
                        kind: 'remote',
                        deviceId: device.id,
                        url: device.targetUrl,
                        name: device.name,
                        icon: device.icon ?? 'auto',
                        os: device.os,
                      })
                    }}
                  >
                    <IconEditOutlineRegular size={13} />
                  </button>
                </Tooltip>
                <span className={dotClass} />
                {statusText && <span className="dsh-ts-dev-status-text">{statusText}</span>}
                {device.status === 'connected' ? (
                  <Tooltip label="刷新设备会话" side="top" portal>
                    <button
                      type="button"
                      className="dsh-ts-sb-icon-btn dsh-ts-dev-hover-action"
                      disabled={isBusy}
                      aria-label="刷新设备会话"
                      onClick={(e) => {
                        e.stopPropagation()
                        void handleRefreshOrConnect(device)
                      }}
                    >
                      <IconRefreshOutlineRegular size={13} />
                    </button>
                  </Tooltip>
                ) : device.status !== 'pending-approval' ? (
                  <button
                    type="button"
                    className="dsh-ts-dev-connect-link"
                    disabled={isBusy}
                    onClick={(e) => {
                      e.stopPropagation()
                      void handleRefreshOrConnect(device)
                    }}
                  >
                    {device.hasGrant ? '重连' : '连接'}
                  </button>
                ) : null}
              </div>
            </div>

            {!isCollapsed && device.status === 'pending-approval' && (
              <div className="dsh-ts-sb-hint">
                等待远端确认（核对码 <strong>{device.verificationCode}</strong>）
              </div>
            )}

            {!isCollapsed && device.lastError && device.status !== 'connected' && (
              <div className="dsh-ts-sb-err">{device.lastError}</div>
            )}

            {!isCollapsed && device.status === 'connected' && (
              <div className="dsh-ts-sb-projects">
                {projects.map((project) => {
                  const pKey = `${device.id}:${project.workspaceId}`
                  const pCollapsed = Boolean(collapsedProjects[pKey])
                  const expanded = Boolean(expandedLists[pKey])
                  const visibleSessions = expanded
                    ? project.sessions
                    : project.sessions.slice(0, MAX_VISIBLE_SESSIONS)
                  const hiddenCount = project.sessions.length - visibleSessions.length
                  const hasActiveChild = project.sessions.some(
                    (s) => active?.deviceId === device.id && active?.sessionId === s.sessionId,
                  )

                  const isUnassigned = Boolean(project.isUnassigned)
                  const hasSessions = project.sessions.length > 0

                  return (
                    <div key={pKey} className="dsh-ts-sb-project">
                      <div
                        className={
                          isUnassigned
                            ? 'dsh-ts-sb-project-row dsh-ts-local-scratch-row'
                            : 'dsh-ts-sb-project-row'
                        }
                        aria-expanded={hasSessions ? !pCollapsed : undefined}
                      >
                        <button
                          type="button"
                          className="dsh-ts-sb-project-btn"
                          disabled={isUnassigned && !hasSessions && isBusy}
                          onClick={() => {
                            if (isUnassigned && !hasSessions) {
                              void handleNewSession(device, project)
                            } else {
                              setCollapsedProjects((prev) => ({ ...prev, [pKey]: !prev[pKey] }))
                            }
                          }}
                        >
                          <span className="dsh-ts-sb-slot">
                            {isUnassigned && !hasSessions ? (
                              <UnassignedFolderIcon />
                            ) : (
                              <>
                                <span
                                  className={`dsh-ts-sb-folder-glyph ${hasActiveChild ? 'dsh-ts-sb-folder-active' : ''}`}
                                >
                                  {isUnassigned ? (
                                    <UnassignedFolderIcon />
                                  ) : pCollapsed ? (
                                    <IconFolderCloseRegular size={16} />
                                  ) : (
                                    <IconFolderOpenRegular size={16} />
                                  )}
                                </span>
                                <span
                                  className={`dsh-ts-sb-project-chevron ${!pCollapsed ? 'dsh-ts-sb-project-chevron-open' : ''}`}
                                >
                                  <IconTriangleRightFillRegular size={10} />
                                </span>
                              </>
                            )}
                          </span>
                          <span className="dsh-ts-sb-project-name">{project.title}</span>
                        </button>
                        <Tooltip
                          label={
                            isUnassigned
                              ? '新建无项目会话（独立子目录）'
                              : `在 ${project.title} 中新建会话`
                          }
                          side="top"
                          portal
                        >
                          <button
                            type="button"
                            className={
                              isUnassigned
                                ? 'dsh-ts-sb-icon-btn'
                                : 'dsh-ts-sb-icon-btn dsh-ts-sb-hover-only'
                            }
                            aria-label={
                              isUnassigned ? '新建无项目会话' : `在 ${project.title} 中新建会话`
                            }
                            disabled={isBusy}
                            onClick={() => void handleNewSession(device, project)}
                          >
                            <IconNewChatOutlineRegular size={14} />
                          </button>
                        </Tooltip>
                      </div>

                      {!pCollapsed && visibleSessions.length > 0 && (
                        <div className="dsh-ts-sb-sessions">
                          {visibleSessions.map((session) => {
                            const isSelected =
                              active?.deviceId === device.id && active?.sessionId === session.sessionId
                            const alertCount = session.pendingApprovals + session.pendingQuestions
                            const dotState =
                              alertCount > 0 ? 'warning' : session.running ? 'ongoing' : 'idle'
                            const timeStr = formatShortTime(session.updatedAt)

                            return (
                              <button
                                key={session.sessionId}
                                type="button"
                                className={
                                  isSelected
                                    ? 'dsh-ts-sb-session dsh-ts-sb-session-active'
                                    : 'dsh-ts-sb-session'
                                }
                                onClick={() =>
                                  selectRemoteSession({
                                    deviceId: device.id,
                                    sessionId: session.sessionId,
                                    projectTitle: project.title,
                                  })
                                }
                              >
                                <span className="dsh-ts-sb-slot">
                                  {dotState !== 'idle' ? (
                                    <StateDot state={dotState} />
                                  ) : (
                                    <span className="dsh-ts-sb-idle-spacer" />
                                  )}
                                </span>
                                <span className="dsh-ts-sb-session-title">{session.title}</span>
                                {alertCount > 0 ? (
                                  <span className="dsh-ts-sb-alert-pill" title="等待远程授权或回答">
                                    需授权
                                  </span>
                                ) : (
                                  timeStr && <span className="dsh-ts-sb-time">{timeStr}</span>
                                )}
                              </button>
                            )
                          })}
                          {hiddenCount > 0 && (
                            <button
                              type="button"
                              className="dsh-ts-sb-more"
                              onClick={() => setExpandedLists((prev) => ({ ...prev, [pKey]: true }))}
                            >
                              再显示 {hiddenCount} 个
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        )
      })}
    </div>
  )

  const localScratchNode = (
    <div className="dsh-ts-sb-project-row dsh-ts-local-scratch-row">
      <Tooltip
        label="在专用隔离目录下新建独立子目录会话（无需先绑定本地项目）"
        side="right"
        delayMs={400}
        portal
      >
        <button
          type="button"
          className="dsh-ts-sb-project-btn"
          disabled={creatingLocalScratch}
          onClick={() => void handleNewLocalScratchSession()}
        >
          <span className="dsh-ts-sb-slot">
            <UnassignedFolderIcon />
          </span>
          <span className="dsh-ts-sb-project-name">无项目</span>
        </button>
      </Tooltip>
      <Tooltip label="新建无项目会话（独立子目录）" side="top" portal>
        <button
          type="button"
          className="dsh-ts-sb-icon-btn"
          aria-label="新建无项目会话"
          disabled={creatingLocalScratch}
          onClick={() => void handleNewLocalScratchSession()}
        >
          <IconNewChatOutlineRegular size={14} />
        </button>
      </Tooltip>
    </div>
  )

  // Render an invisible 0px anchor in the footer seat; all visible device UI portals directly into
  // the native scrollable `[data-sidebar-list-area]` so there is NO separate footer card.
  return (
    <>
      <span ref={anchorRef} style={{ display: 'none' }} aria-hidden="true" />
      {hosts && hasRemoteDevices && createPortal(localHeaderNode, hosts.localHeaderHost)}
      {hosts && createPortal(localScratchNode, hosts.localScratchHost)}
      {hosts && hasRemoteDevices && createPortal(remoteListNode, hosts.remoteListHost)}
      <EditDeviceModal
        target={editTarget}
        busy={savingEdit}
        onClose={() => setEditTarget(null)}
        onSave={handleSaveDeviceEdit}
        onRemove={editTarget?.kind === 'remote' ? handleRemoveEditedDevice : undefined}
      />
    </>
  )
}
