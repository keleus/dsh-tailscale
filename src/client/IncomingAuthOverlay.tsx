import { useCallback, useState } from 'react'
import { tailscaleApi } from './api.js'
import { setRcSnapshot, useRemoteControlStore } from './remote-store.js'

/**
 * Floating native DSH overlay (`shell.overlay`) shown on the Controlled Host whenever
 * another DSH device requests remote control authorization.
 */
export function IncomingAuthOverlay() {
  const { rc } = useRemoteControlStore()
  const [busyId, setBusyId] = useState<string | null>(null)
  const requests = rc?.incomingRequests ?? []

  const decide = useCallback(async (requestId: string, approve: boolean) => {
    setBusyId(requestId)
    try {
      const res = await tailscaleApi.decideIncomingAuth(requestId, approve)
      setRcSnapshot(res.state)
    } finally {
      setBusyId(null)
    }
  }, [])

  if (requests.length === 0) return null

  return (
    <div className="dsh-ts-overlay-stack" aria-live="assertive">
      {requests.map((req) => (
        <div key={req.requestId} className="dsh-ts-overlay-card" role="dialog" aria-label="远程控制授权请求">
          <div className="dsh-ts-overlay-head">
            <strong>收到远程控制请求</strong>
            <span className="dsh-ts-badge dsh-ts-badge-warn">需本机授权</span>
          </div>
          <div className="dsh-ts-card-desc">
            设备 <strong>{req.clientName}</strong>（{req.clientHost} · {req.clientOs}
            ）请求控制全部会话与工具审批，授权永久有效，可随时撤销。请核对连接来源和两端核对码。
            <br />
            来源 <code>{req.peerId}</code>
          </div>
          <div className="dsh-ts-row">
            <span className="dsh-ts-label">核对码：</span>
            <code className="dsh-ts-code" style={{ fontSize: 15, fontWeight: 600, letterSpacing: 1 }}>
              {req.verificationCode}
            </code>
          </div>
          <div className="dsh-ts-row">
            <button
              type="button"
              className="dsh-ts-btn dsh-ts-btn-primary"
              disabled={busyId === req.requestId}
              onClick={() => void decide(req.requestId, true)}
            >
              允许控制
            </button>
            <button
              type="button"
              className="dsh-ts-btn dsh-ts-btn-danger"
              disabled={busyId === req.requestId}
              onClick={() => void decide(req.requestId, false)}
            >
              拒绝
            </button>
          </div>
        </div>
      ))}
    </div>
  )
}
