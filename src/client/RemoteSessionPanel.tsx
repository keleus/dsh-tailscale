import { useCallback, useEffect, useRef, useState } from 'react'
import type {
  ForwardedApprovalRequest,
  ForwardedQuestionRequest,
  RemoteSessionDetail,
  RemoteSessionEventItem,
} from '../types.js'
import { tailscaleApi } from './api.js'
import { refreshRcState, returnToLocalConversation, useRemoteControlStore } from './remote-store.js'

function extractMessageText(data: unknown): {
  text: string
  thinking?: string
  toolCalls?: Array<{ name: string; input: unknown }>
} {
  if (typeof data === 'string') return { text: data }
  if (!data || typeof data !== 'object') return { text: '' }
  const rec = data as Record<string, unknown>

  const content = rec.content ?? (rec.message as Record<string, unknown> | undefined)?.content
  if (typeof content === 'string') return { text: content }

  if (Array.isArray(content)) {
    const texts: string[] = []
    const thinkings: string[] = []
    const toolCalls: Array<{ name: string; input: unknown }> = []
    for (const part of content) {
      if (typeof part === 'string') {
        texts.push(part)
        continue
      }
      if (!part || typeof part !== 'object') continue
      const block = part as Record<string, unknown>
      const type = String(block.type ?? '')
      if (type === 'text' && typeof block.text === 'string') {
        texts.push(block.text)
      } else if (
        (type === 'thinking' || type === 'reasoning') &&
        typeof (block.thinking ?? block.text) === 'string'
      ) {
        thinkings.push(String(block.thinking ?? block.text))
      } else if (type === 'tool_use' || type === 'tool-call' || type === 'tool_call') {
        toolCalls.push({
          name: String(block.name ?? block.toolName ?? 'tool'),
          input: block.input ?? block.arguments ?? {},
        })
      }
    }
    return {
      text: texts.join('\n').trim(),
      thinking: thinkings.length ? thinkings.join('\n').trim() : undefined,
      toolCalls: toolCalls.length ? toolCalls : undefined,
    }
  }

  if (typeof rec.text === 'string') return { text: rec.text }
  if (typeof rec.error === 'string') return { text: rec.error }
  if (typeof rec.message === 'string') return { text: rec.message }
  return { text: '' }
}

function formatJsonPreview(val: unknown): string {
  if (typeof val === 'string') return val
  try {
    return JSON.stringify(val, null, 2)
  } catch {
    return String(val)
  }
}

function SessionEventView({ item }: { item: RemoteSessionEventItem }) {
  const data = (item.data ?? {}) as Record<string, unknown>

  if (item.type === 'user/message') {
    const { text } = extractMessageText(data)
    if (!text) return null
    return (
      <div className="dsh-ts-msg dsh-ts-msg-user">
        <div className="dsh-ts-msg-bubble">{text}</div>
      </div>
    )
  }

  if (item.type === 'assistant/message') {
    const { text, thinking, toolCalls } = extractMessageText(data)
    if (!text && !thinking && !toolCalls?.length) return null
    return (
      <div className="dsh-ts-msg dsh-ts-msg-assistant">
        {thinking && (
          <details className="dsh-ts-collapse">
            <summary>思考过程</summary>
            <pre className="dsh-ts-pre">{thinking}</pre>
          </details>
        )}
        {text && <div className="dsh-ts-msg-text">{text}</div>}
        {toolCalls?.map((tc, i) => (
          <details key={i} className="dsh-ts-tool-card">
            <summary>
              <span className="dsh-ts-badge dsh-ts-badge-accent">工具调用</span>
              <span>{tc.name}</span>
            </summary>
            <pre className="dsh-ts-pre">{formatJsonPreview(tc.input)}</pre>
          </details>
        ))}
      </div>
    )
  }

  if (item.type === 'tool/call') {
    const toolName = String(data.toolName ?? data.name ?? 'tool')
    const args = data.args ?? data.input ?? data.arguments ?? {}
    return (
      <details className="dsh-ts-tool-card">
        <summary>
          <span className="dsh-ts-badge dsh-ts-badge-accent">工具调用</span>
          <span>{toolName}</span>
        </summary>
        <pre className="dsh-ts-pre">{formatJsonPreview(args)}</pre>
      </details>
    )
  }

  if (item.type === 'tool/result') {
    const toolName = String(data.toolName ?? data.name ?? 'tool')
    const isErr = Boolean(data.isError ?? data.error)
    const content = data.content ?? data.result ?? data.output ?? data
    return (
      <details className="dsh-ts-tool-card">
        <summary>
          <span className={isErr ? 'dsh-ts-badge dsh-ts-badge-warn' : 'dsh-ts-badge dsh-ts-badge-ok'}>
            {isErr ? '工具错误' : '工具结果'}
          </span>
          <span>{toolName}</span>
        </summary>
        <pre className="dsh-ts-pre">{formatJsonPreview(content).slice(0, 4000)}</pre>
      </details>
    )
  }

  if (item.type === 'approval/asked' || item.type === 'approval/decided') {
    const toolName = String(data.toolName ?? 'tool')
    const outcome = typeof data.outcome === 'string' ? data.outcome : undefined
    return (
      <div className="dsh-ts-event-pill">
        {item.type === 'approval/asked'
          ? `请求执行授权：${toolName}`
          : `授权结果（${toolName}）：${outcome ?? '已处理'}`}
      </div>
    )
  }

  if (item.type.includes('error')) {
    return <div className="dsh-ts-error">{formatJsonPreview(data.error ?? data.message ?? data)}</div>
  }

  return null
}

function ApprovalCard({
  approval,
  busy,
  onDecide,
}: {
  approval: ForwardedApprovalRequest
  busy: boolean
  onDecide: (id: string, decision: 'allowed-once' | 'rejected') => void
}) {
  return (
    <div className="dsh-ts-approval-card" role="alert">
      <div className="dsh-ts-card-header">
        <div>
          <div className="dsh-ts-item-title">
            <span className="dsh-ts-badge dsh-ts-badge-warn">远端工具执行授权请求</span>
            <span>{approval.toolName}</span>
          </div>
          {(approval.displayReason || approval.reason) && (
            <div className="dsh-ts-card-desc">{approval.displayReason || approval.reason}</div>
          )}
        </div>
        <div className="dsh-ts-row">
          <button
            type="button"
            className="dsh-ts-btn dsh-ts-btn-primary"
            disabled={busy}
            onClick={() => onDecide(approval.id, 'allowed-once')}
          >
            允许一次
          </button>
          <button
            type="button"
            className="dsh-ts-btn dsh-ts-btn-danger"
            disabled={busy}
            onClick={() => onDecide(approval.id, 'rejected')}
          >
            拒绝
          </button>
        </div>
      </div>
    </div>
  )
}

function QuestionCard({
  question,
  busy,
  onSubmit,
}: {
  question: ForwardedQuestionRequest
  busy: boolean
  onSubmit: (id: string, answers: Record<string, string | string[]>) => void
}) {
  const [answers, setAnswers] = useState<Record<string, string>>({})
  return (
    <div className="dsh-ts-auth-box">
      <strong>远端 Agent 提问</strong>
      {question.questions.map((q, idx) => {
        const key = String(idx)
        return (
          <div key={key} className="dsh-ts-field">
            <span className="dsh-ts-label">{q.question}</span>
            {q.options && q.options.length > 0 && (
              <div className="dsh-ts-row">
                {q.options.map((opt) => (
                  <button
                    key={opt.label}
                    type="button"
                    className={answers[key] === opt.label ? 'dsh-ts-btn dsh-ts-btn-primary' : 'dsh-ts-btn'}
                    onClick={() => setAnswers((prev) => ({ ...prev, [key]: opt.label }))}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            )}
            <input
              type="text"
              className="dsh-ts-input"
              placeholder="输入回复或选择上方选项"
              value={answers[key] ?? ''}
              onChange={(e) => setAnswers((prev) => ({ ...prev, [key]: e.target.value }))}
            />
          </div>
        )
      })}
      <div className="dsh-ts-row">
        <button
          type="button"
          className="dsh-ts-btn dsh-ts-btn-primary"
          disabled={busy}
          onClick={() => onSubmit(question.id, answers)}
        >
          提交回复
        </button>
      </div>
    </div>
  )
}

export function RemoteSessionPanel() {
  const { rc, active } = useRemoteControlStore()
  const device = rc?.remoteDevices.find((d) => d.id === active?.deviceId)
  if (!active || device?.status !== 'connected') {
    return (
      <div className="dsh-ts-rc-empty">
        <p>
          {device?.reconnecting
            ? `远端设备「${device.name}」暂时离线，正在后台自动重连…`
            : '未连接远端会话，请从左侧远程设备列表选择或重新连接。'}
        </p>
        <button type="button" className="dsh-ts-btn" onClick={returnToLocalConversation}>
          返回本地会话
        </button>
      </div>
    )
  }
  return (
    <ConnectedSession key={JSON.stringify([device.id, active.sessionId])} device={device} active={active} />
  )
}

function ConnectedSession({
  device,
  active,
}: {
  device: import('../types.js').ConnectedRemoteDevice
  active: import('./remote-store.js').ActiveRemoteSelection
}) {
  const [detail, setDetail] = useState<RemoteSessionDetail | null>(null)
  const [promptText, setPromptText] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const scrollRef = useRef<HTMLDivElement | null>(null)

  const live = useRef(true)
  useEffect(() => {
    live.current = true
    return () => {
      live.current = false
    }
  }, [])

  const loadSession = useCallback(async () => {
    if (!live.current) return
    try {
      const next = await tailscaleApi.getRemoteSession(active.deviceId, active.sessionId)
      setDetail(next)
      setError(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [active])

  useEffect(() => {
    setDetail(null)
    setError(null)
    void loadSession()
  }, [loadSession])

  // Poll faster when running or waiting for approval so streamed messages & approvals stay live
  useEffect(() => {
    if (!live.current) return
    const fast =
      detail?.running ||
      (detail?.pendingApprovals.length ?? 0) > 0 ||
      (detail?.pendingQuestions.length ?? 0) > 0
    const timer = window.setInterval(
      () => {
        void loadSession()
      },
      fast ? 1200 : 3000,
    )
    return () => window.clearInterval(timer)
  }, [active, detail?.running, detail?.pendingApprovals.length, detail?.pendingQuestions.length, loadSession])

  useEffect(() => {
    const el = scrollRef.current
    if (el) {
      el.scrollTop = el.scrollHeight
    }
  }, [detail?.events.length, detail?.pendingApprovals.length])

  const handleSend = useCallback(async () => {
    if (!active || !promptText.trim()) return
    setBusy(true)
    setError(null)
    try {
      await tailscaleApi.sendRemotePrompt(active.deviceId, active.sessionId, promptText.trim())
      setPromptText('')
      await loadSession()
      void refreshRcState()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }, [active, promptText, loadSession])

  const handleCancel = useCallback(async () => {
    if (!live.current) return
    setBusy(true)
    try {
      await tailscaleApi.cancelRemoteSession(active.deviceId, active.sessionId)
      await loadSession()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }, [active, loadSession])

  const handleDecideApproval = useCallback(
    async (approvalId: string, decision: 'allowed-once' | 'rejected') => {
      if (!live.current) return
      setBusy(true)
      try {
        await tailscaleApi.decideRemoteApproval(active.deviceId, approvalId, decision)
        await loadSession()
        void refreshRcState()
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
      } finally {
        setBusy(false)
      }
    },
    [active, loadSession],
  )

  const handleAnswerQuestion = useCallback(
    async (questionId: string, answers: Record<string, string | string[]>) => {
      if (!live.current) return
      setBusy(true)
      try {
        await tailscaleApi.answerRemoteQuestion(active.deviceId, questionId, answers)
        await loadSession()
        void refreshRcState()
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
      } finally {
        setBusy(false)
      }
    },
    [active, loadSession],
  )

  return (
    <div className="dsh-ts-rc-panel">
      <header className="dsh-ts-rc-header">
        <div className="dsh-ts-row">
          <button type="button" className="dsh-ts-btn" onClick={returnToLocalConversation}>
            ← 本地会话
          </button>
          <span className="dsh-ts-badge dsh-ts-badge-accent">{device.name}</span>
          {active.projectTitle && <span className="dsh-ts-hint">/ {active.projectTitle}</span>}
          <strong className="dsh-ts-rc-title">{detail?.title ?? active.sessionId.slice(0, 8)}</strong>
        </div>
        <div className="dsh-ts-row">
          {detail?.running && (
            <span className="dsh-ts-badge dsh-ts-badge-ok">
              <span className="dsh-ts-dot" />
              远端执行中
            </span>
          )}
          <button type="button" className="dsh-ts-btn" onClick={() => void loadSession()}>
            刷新
          </button>
          {detail?.running && (
            <button
              type="button"
              className="dsh-ts-btn dsh-ts-btn-danger"
              disabled={busy}
              onClick={() => void handleCancel()}
            >
              停止生成
            </button>
          )}
        </div>
      </header>

      {error && (
        <div className="dsh-ts-error" style={{ margin: '8px 16px 0' }}>
          {error}
        </div>
      )}

      <div ref={scrollRef} className="dsh-ts-rc-messages">
        {!detail ? (
          <div className="dsh-ts-hint">正在加载远端会话内容...</div>
        ) : detail.events.length === 0 ? (
          <div className="dsh-ts-hint">该远端会话暂无消息，在下方输入内容开始远程控制。</div>
        ) : (
          detail.events.map((item) => <SessionEventView key={`${item.seq}-${item.type}`} item={item} />)
        )}
      </div>

      {/* Forwarded Pending Approvals & Questions */}
      {((detail?.pendingApprovals.length ?? 0) > 0 || (detail?.pendingQuestions.length ?? 0) > 0) && (
        <div className="dsh-ts-rc-interactions">
          {detail?.pendingApprovals.map((ap) => (
            <ApprovalCard
              key={ap.id}
              approval={ap}
              busy={busy}
              onDecide={(id, dec) => void handleDecideApproval(id, dec)}
            />
          ))}
          {detail?.pendingQuestions.map((q) => (
            <QuestionCard
              key={q.id}
              question={q}
              busy={busy}
              onSubmit={(id, ans) => void handleAnswerQuestion(id, ans)}
            />
          ))}
        </div>
      )}

      <footer className="dsh-ts-rc-composer">
        <textarea
          className="dsh-ts-rc-textarea"
          rows={2}
          placeholder={`向远端设备 ${device.name} 发送消息（Enter 发送，Shift+Enter 换行）...`}
          value={promptText}
          onChange={(e) => setPromptText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault()
              void handleSend()
            }
          }}
        />
        <button
          type="button"
          className="dsh-ts-btn dsh-ts-btn-primary"
          disabled={busy || !promptText.trim()}
          onClick={() => void handleSend()}
        >
          发送
        </button>
      </footer>
    </div>
  )
}
