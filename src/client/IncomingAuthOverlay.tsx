import { useCallback, useEffect, useRef, useState } from 'react'
import { Button, StateDot, Toast } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { tailscaleApi } from './api.js'
import { setRcSnapshot, useRemoteControlStore } from './remote-store.js'

/**
 * Global floating top-right overlay (`shell.overlay`) for both sides of Tailscale authorization:
 * - Outgoing requests: shows a sleek "等待授权" card with verification code & cancel action
 *   as soon as the user clicks "申请连接".
 * - Incoming requests: shows a sleek "收到连接请求" card with verification code & "允许连接" / "拒绝".
 */
export function IncomingAuthOverlay() {
  const { rc } = useRemoteControlStore()
  const [busyId, setBusyId] = useState<string | null>(null)
  const [toast, setToast] = useState<{ seq: number; text: string; tone?: 'success' } | null>(null)
  const toastSeq = useRef(0)
  const prevPendingRef = useRef<Map<string, string>>(new Map())

  const incomingRequests = rc?.incomingRequests ?? []
  const pendingOutgoing = (rc?.remoteDevices ?? []).filter((d) => d.status === 'pending-approval')

  // Announce transition when a pending outgoing request gets approved or rejected
  useEffect(() => {
    const devices = rc?.remoteDevices ?? []
    const prev = prevPendingRef.current
    for (const [id, name] of prev) {
      const current = devices.find((d) => d.id === id)
      if (!current) continue
      if (current.status === 'connected') {
        toastSeq.current += 1
        setToast({ seq: toastSeq.current, text: `已连接到「${name}」`, tone: 'success' })
      } else if (current.status === 'rejected') {
        toastSeq.current += 1
        setToast({ seq: toastSeq.current, text: `「${name}」拒绝了连接请求` })
      }
    }
    const next = new Map<string, string>()
    for (const d of devices) {
      if (d.status === 'pending-approval') {
        next.set(d.id, d.name)
      }
    }
    prevPendingRef.current = next
  }, [rc?.remoteDevices])

  const decideIncoming = useCallback(async (requestId: string, approve: boolean) => {
    setBusyId(requestId)
    try {
      const res = await tailscaleApi.decideIncomingAuth(requestId, approve)
      setRcSnapshot(res.state)
    } finally {
      setBusyId(null)
    }
  }, [])

  const cancelOutgoing = useCallback(async (deviceId: string) => {
    setBusyId(deviceId)
    try {
      const state = await tailscaleApi.disconnectRemoteDevice(deviceId)
      setRcSnapshot(state)
    } finally {
      setBusyId(null)
    }
  }, [])

  const hasCards = incomingRequests.length > 0 || pendingOutgoing.length > 0

  return (
    <>
      {hasCards && (
        <div className="dsh-ts-overlay-stack" aria-live="polite">
          {/* Outgoing waiting-for-approval cards (Controller side) */}
          {pendingOutgoing.map((dev) => (
            <div
              key={`out-${dev.id}`}
              className="dsh-ts-overlay-card"
              role="status"
              aria-label={`等待 ${dev.name} 授权`}
            >
              <div className="dsh-ts-overlay-head">
                <div className="dsh-ts-overlay-title">
                  <StateDot state="ongoing" />
                  <strong>等待授权</strong>
                </div>
                <span className="dsh-ts-overlay-device">{dev.name}</span>
              </div>
              <div className="dsh-ts-overlay-desc">
                已发送连接申请，请在「<strong>{dev.name}</strong>」右上角点击允许连接。
              </div>
              {dev.verificationCode && (
                <div className="dsh-ts-overlay-code-row">
                  <span className="dsh-ts-label">核对码</span>
                  <code className="dsh-ts-overlay-code">{dev.verificationCode}</code>
                </div>
              )}
              <div className="dsh-ts-overlay-actions">
                <Button
                  variant="outline"
                  size="sm"
                  disabled={busyId === dev.id}
                  onClick={() => void cancelOutgoing(dev.id)}
                >
                  取消申请
                </Button>
              </div>
            </div>
          ))}

          {/* Incoming authorization approval cards (Controlled Host side) */}
          {incomingRequests.map((req) => (
            <div
              key={`in-${req.requestId}`}
              className="dsh-ts-overlay-card"
              role="dialog"
              aria-label="收到远程连接请求"
            >
              <div className="dsh-ts-overlay-head">
                <div className="dsh-ts-overlay-title">
                  <StateDot state="warning" />
                  <strong>收到连接请求</strong>
                </div>
                <span className="dsh-ts-overlay-device">{req.clientName}</span>
              </div>
              <div className="dsh-ts-overlay-desc">
                设备 <strong>{req.clientName}</strong>
                {req.clientOs ? `（${req.clientOs}）` : ''}申请连接本机，授权后可远程查看与操作会话。
              </div>
              <div className="dsh-ts-overlay-code-row">
                <span className="dsh-ts-label">核对码</span>
                <code className="dsh-ts-overlay-code">{req.verificationCode}</code>
              </div>
              <div className="dsh-ts-overlay-actions">
                <Button
                  variant="outline"
                  size="sm"
                  disabled={busyId === req.requestId}
                  onClick={() => void decideIncoming(req.requestId, false)}
                >
                  拒绝
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  disabled={busyId === req.requestId}
                  onClick={() => void decideIncoming(req.requestId, true)}
                >
                  允许连接
                </Button>
              </div>
            </div>
          ))}
        </div>
      )}

      {toast && (
        <Toast
          key={toast.seq}
          text={toast.text}
          tone={toast.tone}
          onDone={() => setToast(null)}
        />
      )}
    </>
  )
}
