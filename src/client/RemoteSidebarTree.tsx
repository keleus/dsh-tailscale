import { useCallback, useState } from 'react'
import type { ConnectedRemoteDevice, RemoteProjectNode } from '../types.js'
import { tailscaleApi } from './api.js'
import { refreshRcState, selectRemoteSession, setRcSnapshot, useRemoteControlStore } from './remote-store.js'

const MAX_VISIBLE_SESSIONS = 5

function OsGlyph({ os }: { os: string }) {
  const lower = os.toLowerCase()
  if (lower.includes('mac') || lower.includes('darwin')) {
    return (
      <svg
        className="dsh-ts-sb-icon"
        viewBox="0 0 16 16"
        width="14"
        height="14"
        fill="currentColor"
        aria-hidden="true"
      >
        <path d="M11.182 8.27c-.015-1.56 1.275-2.31 1.333-2.347-.727-1.062-1.857-1.208-2.257-1.224-.959-.098-1.874.565-2.36.565-.487 0-1.239-.551-2.036-.536-1.048.015-2.014.61-2.553 1.547-1.09 1.89-.278 4.688.783 6.22.519.749 1.137 1.592 1.949 1.562.782-.031 1.078-.506 2.023-.506.946 0 1.212.506 2.037.49.842-.016 1.375-.765 1.89-1.516.596-.871.842-1.714.856-1.758-.018-.008-1.64-.63-1.656-2.501zM9.644 3.686c.431-.522.722-1.249.643-1.972-.622.025-1.375.414-1.82.936-.399.461-.748 1.201-.654 1.91.693.054 1.4-.352 1.831-.874z" />
      </svg>
    )
  }
  return (
    <svg
      className="dsh-ts-sb-icon"
      viewBox="0 0 16 16"
      width="14"
      height="14"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      aria-hidden="true"
    >
      <rect x="2" y="2.5" width="12" height="8.5" rx="1.8" />
      <path d="M5.5 13.5h5M8 11v2.5" strokeLinecap="round" />
    </svg>
  )
}

function FolderGlyph({ unassigned }: { unassigned?: boolean }) {
  if (unassigned) {
    return (
      <svg
        className="dsh-ts-sb-folder-muted"
        viewBox="0 0 16 16"
        width="14"
        height="14"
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
  return (
    <svg
      className="dsh-ts-sb-folder"
      viewBox="0 0 16 16"
      width="14"
      height="14"
      fill="currentColor"
      aria-hidden="true"
    >
      <path d="M2 4.4A1.4 1.4 0 0 1 3.4 3h2.65c.38 0 .74.16 1 .44L8 4.4h4.6A1.4 1.4 0 0 1 14 5.8v5.8A1.4 1.4 0 0 1 12.6 13H3.4A1.4 1.4 0 0 1 2 11.6V4.4Z" />
    </svg>
  )
}

function SessionGlyph() {
  return (
    <svg
      className="dsh-ts-sb-session-icon"
      viewBox="0 0 16 16"
      width="13"
      height="13"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      aria-hidden="true"
    >
      <path d="M8 2.5 12.5 13 8 10.3 3.5 13 8 2.5Z" strokeLinejoin="round" />
    </svg>
  )
}

export interface RemoteSidebarTreeProps {
  wide: boolean
}

export function RemoteSidebarTree({ wide }: RemoteSidebarTreeProps) {
  const { rc, active } = useRemoteControlStore()
  const [collapsedDevices, setCollapsedDevices] = useState<Record<string, boolean>>({})
  const [collapsedProjects, setCollapsedProjects] = useState<Record<string, boolean>>({})
  const [expandedLists, setExpandedLists] = useState<Record<string, boolean>>({})
  const [busyDevice, setBusyDevice] = useState<string | null>(null)

  const devices = rc?.remoteDevices ?? []
  const incomingCount = rc?.incomingRequests.length ?? 0

  const handleRefresh = useCallback(async (device: ConnectedRemoteDevice) => {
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

  const handleNewSession = useCallback(async (device: ConnectedRemoteDevice, project: RemoteProjectNode) => {
    setBusyDevice(device.id)
    try {
      const res = await tailscaleApi.createRemoteSession(
        device.id,
        project.isUnassigned ? undefined : project.workspaceId,
        project.path,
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

  if (devices.length === 0 && incomingCount === 0) {
    return null
  }

  // Collapsed sidebar rail: show compact remote icon with pending badge
  if (!wide) {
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
    return (
      <div className="dsh-ts-sb-rail">
        <button
          type="button"
          className="dsh-ts-sb-rail-btn"
          title={`远程设备 (${devices.length})`}
          onClick={() => {
            const first = devices.find((d) => d.status === 'connected')
            const firstSession = first?.tree?.projects.flatMap((p) => p.sessions)[0]
            if (first && firstSession) {
              selectRemoteSession({ deviceId: first.id, sessionId: firstSession.sessionId })
            }
          }}
        >
          <OsGlyph os="linux" />
          {totalPending > 0 && <span className="dsh-ts-sb-rail-dot" />}
        </button>
      </div>
    )
  }

  return (
    <div className="dsh-ts-sb-tree" aria-label="远程设备列表">
      {devices.map((device) => {
        const isCollapsed = Boolean(collapsedDevices[device.id])
        const projects = device.tree?.projects ?? []
        const isBusy = busyDevice === device.id
        const statusLabel =
          device.status === 'connected'
            ? '已连接'
            : device.status === 'pending-approval'
              ? `待授权 ${device.verificationCode ?? ''}`
              : device.reconnecting
                ? '重连中…'
                : device.status === 'rejected'
                  ? '已拒绝'
                  : '未连接'

        return (
          <div key={device.id} className="dsh-ts-sb-device">
            <div className="dsh-ts-sb-device-head">
              <button
                type="button"
                className="dsh-ts-sb-device-toggle"
                onClick={() => setCollapsedDevices((prev) => ({ ...prev, [device.id]: !prev[device.id] }))}
              >
                <OsGlyph os={device.os} />
                <span className="dsh-ts-sb-device-name">{device.name}</span>
              </button>
              <div className="dsh-ts-sb-device-meta">
                <span
                  className={
                    device.status === 'connected'
                      ? 'dsh-ts-sb-status dsh-ts-sb-status-ok'
                      : device.status === 'pending-approval' || device.reconnecting
                        ? 'dsh-ts-sb-status dsh-ts-sb-status-warn'
                        : 'dsh-ts-sb-status'
                  }
                >
                  <span className="dsh-ts-dot" />
                  {statusLabel}
                </span>
                <button
                  type="button"
                  className="dsh-ts-sb-mini-btn"
                  disabled={isBusy}
                  title={device.status === 'connected' ? '刷新设备列表' : '连接并申请授权'}
                  onClick={() => void handleRefresh(device)}
                >
                  {device.status === 'connected' ? '↻' : '连'}
                </button>
              </div>
            </div>

            {!isCollapsed && device.status === 'pending-approval' && (
              <div className="dsh-ts-sb-hint">
                请在远端设备同意授权（核对码 <strong>{device.verificationCode}</strong>）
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

                  return (
                    <div key={pKey} className="dsh-ts-sb-project">
                      <div className="dsh-ts-sb-project-row">
                        <button
                          type="button"
                          className="dsh-ts-sb-project-btn"
                          onClick={() => setCollapsedProjects((prev) => ({ ...prev, [pKey]: !prev[pKey] }))}
                        >
                          <FolderGlyph unassigned={project.isUnassigned} />
                          <span className="dsh-ts-sb-project-name">{project.title}</span>
                        </button>
                        <button
                          type="button"
                          className="dsh-ts-sb-mini-btn dsh-ts-sb-hover-only"
                          title={`在 ${project.title} 中新建远程会话`}
                          onClick={() => void handleNewSession(device, project)}
                        >
                          +
                        </button>
                      </div>

                      {!pCollapsed && visibleSessions.length > 0 && (
                        <div className="dsh-ts-sb-sessions">
                          {visibleSessions.map((session) => {
                            const isSelected =
                              active?.deviceId === device.id && active?.sessionId === session.sessionId
                            const alertCount = session.pendingApprovals + session.pendingQuestions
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
                                <SessionGlyph />
                                <span className="dsh-ts-sb-session-title">{session.title}</span>
                                {alertCount > 0 && (
                                  <span className="dsh-ts-sb-alert-pill" title="等待远程授权或回答">
                                    需授权
                                  </span>
                                )}
                                {session.running && alertCount === 0 && (
                                  <span className="dsh-ts-sb-running-dot" title="运行中" />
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
}
