import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Button,
  DisclosureRow,
  IconChevronDownOutlineRegular,
  IconCloseCircleFillRegular,
  IconDataOutlineRegular,
  IconPlanOutlineRegular,
  IconPlusOutlineMedium,
  IconSparkleRegular,
  JsonBlock,
  MarkdownText,
  Menu,
  PermissionIconAutoReviewMedium,
  PermissionIconAutoReviewRegular,
  PermissionIconFullAccessMedium,
  PermissionIconFullAccessRegular,
  PermissionIconReadOnlyMedium,
  PermissionIconReadOnlyRegular,
  PermissionIconWorkspaceWriteMedium,
  PermissionIconWorkspaceWriteRegular,
  StateDot,
  Toast,
  Tooltip,
  UserMessageBubble,
  type MarkdownLabels,
  type MenuEntry,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type {
  ConnectedRemoteDevice,
  ForwardedApprovalRequest,
  ForwardedQuestionRequest,
  RemoteModelOption,
  RemotePermissionOption,
  RemoteSessionDetail,
  RemoteSessionEventItem,
} from '../types.js'
import { tailscaleApi } from './api.js'
import { DeviceIcon } from './DeviceIcons.js'
import {
  refreshRcState,
  returnToLocalConversation,
  useRemoteControlStore,
  type ActiveRemoteSelection,
} from './remote-store.js'

const MARKDOWN_LABELS: MarkdownLabels = {
  code: {
    copyLabel: '复制',
    copiedLabel: '已复制',
  },
  footnotes: '脚注',
}

const DEFAULT_PERMISSION_OPTIONS: RemotePermissionOption[] = [
  { value: 'auto-review', name: '自动审批' },
  { value: 'workspace-write', name: '工作区写入' },
  { value: 'read-only', name: '只读' },
  { value: 'full-access', name: '完全访问' },
]

function permissionLabel(value: string, fallbackName?: string): string {
  switch (value) {
    case 'auto-review':
      return '自动审批'
    case 'workspace-write':
      return '工作区写入'
    case 'read-only':
      return '只读'
    case 'full-access':
      return '完全访问'
    default:
      return fallbackName || value
  }
}

function PermissionGlyph({ value, surface }: { value: string; surface: 'trigger' | 'menu' }) {
  switch (value) {
    case 'read-only':
      return surface === 'trigger' ? <PermissionIconReadOnlyMedium /> : <PermissionIconReadOnlyRegular />
    case 'workspace-write':
      return surface === 'trigger' ? <PermissionIconWorkspaceWriteMedium /> : <PermissionIconWorkspaceWriteRegular />
    case 'full-access':
      return surface === 'trigger' ? <PermissionIconFullAccessMedium /> : <PermissionIconFullAccessRegular />
    case 'auto-review':
    default:
      return surface === 'trigger' ? <PermissionIconAutoReviewMedium /> : <PermissionIconAutoReviewRegular />
  }
}

function parseJsonIfString(val: unknown): unknown {
  if (typeof val !== 'string') return val
  const trimmed = val.trim()
  if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) return val
  try {
    return JSON.parse(trimmed)
  } catch {
    return val
  }
}

function extractPlainContentText(content: unknown): string | undefined {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return undefined
  const parts: string[] = []
  for (const part of content) {
    if (typeof part === 'string') {
      parts.push(part)
      continue
    }
    if (!part || typeof part !== 'object') return undefined
    const block = part as Record<string, unknown>
    if (block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
    } else if (block.type === 'image') {
      parts.push('[图片]')
    } else {
      return undefined
    }
  }
  return parts.join('\n')
}

function extractMessageText(data: unknown): {
  text: string
  thinking?: string
  toolCalls?: Array<{ id?: string; name: string; input: unknown }>
} {
  if (typeof data === 'string') return { text: data }
  if (!data || typeof data !== 'object') return { text: '' }
  const rec = data as Record<string, unknown>

  const content = rec.content ?? (rec.message as Record<string, unknown> | undefined)?.content
  if (typeof content === 'string') return { text: content }

  if (Array.isArray(content)) {
    const texts: string[] = []
    const thinkings: string[] = []
    const toolCalls: Array<{ id?: string; name: string; input: unknown }> = []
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
      } else if (type === 'image') {
        texts.push('[图片]')
      } else if (type === 'file' || type === 'attachment') {
        const name = typeof block.name === 'string' ? block.name : '附件'
        texts.push(`[${name}]`)
      } else if (
        (type === 'thinking' || type === 'reasoning') &&
        typeof (block.thinking ?? block.text) === 'string'
      ) {
        thinkings.push(String(block.thinking ?? block.text))
      } else if (type === 'tool_use' || type === 'tool-call' || type === 'tool_call') {
        toolCalls.push({
          id: block.id !== undefined ? String(block.id) : undefined,
          name: String(block.name ?? block.toolName ?? 'tool'),
          input: parseJsonIfString(block.input ?? block.arguments ?? {}),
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

function CollapsibleToolRow({
  title,
  icon,
  payload,
  textBody,
  isError,
}: {
  title: string
  icon: React.ReactNode
  payload?: unknown
  textBody?: string
  isError?: boolean
}) {
  const [open, setOpen] = useState(false)
  const toggle = useCallback(() => setOpen((v) => !v), [])
  return (
    <div className={isError ? 'dsh-ts-process-row dsh-ts-process-row-err' : 'dsh-ts-process-row'}>
      <DisclosureRow icon={icon} title={title} open={open} expandable onToggle={toggle} expandOnRowClick>
        {textBody !== undefined ? (
          <div className="dsh-ts-thinking-body">
            <MarkdownText text={textBody} labels={MARKDOWN_LABELS} variant="compact" />
          </div>
        ) : (
          <div className="dsh-ts-tool-body">
            <JsonBlock
              label={title}
              payload={payload}
              defaultOpen
              truncatedLabel={(total) => `已截断（共 ${total} 字符）`}
            />
          </div>
        )}
      </DisclosureRow>
    </div>
  )
}

function SessionEventView({
  item,
  callNameById,
  toolCallEventIds,
}: {
  item: RemoteSessionEventItem
  callNameById: Map<string, string>
  toolCallEventIds: Set<string>
}) {
  const data = (item.data ?? {}) as Record<string, unknown>

  if (item.type === 'user/message') {
    const source = data.source as Record<string, unknown> | undefined
    if (source?.kind === 'compact-checkpoint') return null
    const { text } = extractMessageText(data)
    if (!text) return null
    return (
      <div className="dsh-ts-chat-row dsh-ts-chat-user-row">
        <UserMessageBubble className="dsh-ts-chat-user-bubble">{text}</UserMessageBubble>
      </div>
    )
  }

  if (item.type === 'assistant/message') {
    const { text, thinking, toolCalls } = extractMessageText(data)
    const visibleToolCalls = toolCalls?.filter((tc) => !tc.id || !toolCallEventIds.has(tc.id))
    if (!text && !thinking && !visibleToolCalls?.length) return null
    return (
      <div className="dsh-ts-chat-row dsh-ts-chat-assistant-row">
        {thinking && (
          <CollapsibleToolRow title="思考过程" icon={<IconSparkleRegular size={14} />} textBody={thinking} />
        )}
        {text && (
          <div className="dsh-ts-chat-markdown">
            <MarkdownText text={text} labels={MARKDOWN_LABELS} />
          </div>
        )}
        {visibleToolCalls?.map((tc, i) => (
          <CollapsibleToolRow
            key={tc.id ?? i}
            title={`调用工具 · ${tc.name}`}
            icon={<StateDot state="done" size={8} />}
            payload={tc.input}
          />
        ))}
      </div>
    )
  }

  if (item.type === 'tool/call') {
    const toolName = String(data.toolName ?? data.name ?? 'tool')
    const args = parseJsonIfString(data.args ?? data.input ?? data.arguments ?? {})
    return (
      <CollapsibleToolRow
        title={`调用工具 · ${toolName}`}
        icon={<StateDot state="done" size={8} />}
        payload={args}
      />
    )
  }

  if (item.type === 'tool/result') {
    const msg = data.message as Record<string, unknown> | undefined
    const source = msg?.source as Record<string, unknown> | undefined
    const callId = source?.callId !== undefined ? String(source.callId) : data.callId !== undefined ? String(data.callId) : undefined
    const toolName =
      (callId ? callNameById.get(callId) : undefined) ??
      (typeof data.toolName === 'string' && data.toolName
        ? data.toolName
        : typeof data.name === 'string' && data.name
          ? data.name
          : 'tool')
    const isErr = Boolean(msg?.isError ?? data.isError ?? data.error)
    const rawContent = msg?.content ?? data.content ?? data.result ?? data.output ?? data
    const plainText = extractPlainContentText(rawContent)
    return (
      <CollapsibleToolRow
        title={`${isErr ? '工具错误' : '工具结果'} · ${toolName}`}
        icon={<StateDot state={isErr ? 'error' : 'done'} size={8} />}
        {...(plainText !== undefined ? { textBody: plainText } : { payload: rawContent })}
        isError={isErr}
      />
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

  if (item.type === 'turn/end') {
    const err = data.error ?? data.failure
    if (!err) return null
    return <div className="dsh-ts-error">{formatJsonPreview(err)}</div>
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
    <div className="dsh-ts-native-takeover" role="alert">
      <div className="dsh-ts-native-takeover-strip">
        <StateDot state={busy ? 'ongoing' : 'warning'} />
        <span>等待工具执行授权</span>
      </div>
      <div className="dsh-ts-native-takeover-body">
        <div className="dsh-ts-native-takeover-title">{approval.toolName}</div>
        {(approval.displayReason || approval.reason) && (
          <div className="dsh-ts-native-takeover-desc">{approval.displayReason || approval.reason}</div>
        )}
      </div>
      <div className="dsh-ts-native-takeover-actions">
        <Button
          variant="outline"
          size="sm"
          disabled={busy}
          onClick={() => onDecide(approval.id, 'rejected')}
        >
          拒绝
        </Button>
        <Button
          variant="primary"
          size="sm"
          disabled={busy}
          onClick={() => onDecide(approval.id, 'allowed-once')}
        >
          允许一次
        </Button>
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
    <div className="dsh-ts-native-takeover">
      <div className="dsh-ts-native-takeover-strip">
        <StateDot state="warning" />
        <span>远端 Agent 提问</span>
      </div>
      <div className="dsh-ts-native-takeover-body">
        {question.questions.map((q, idx) => {
          const key = String(idx)
          return (
            <div key={key} className="dsh-ts-field">
              <span className="dsh-ts-label">{q.question}</span>
              {q.options && q.options.length > 0 && (
                <div className="dsh-ts-row">
                  {q.options.map((opt) => (
                    <Button
                      key={opt.label}
                      variant={answers[key] === opt.label ? 'primary' : 'outline'}
                      size="sm"
                      onClick={() => setAnswers((prev) => ({ ...prev, [key]: opt.label }))}
                    >
                      {opt.label}
                    </Button>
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
      </div>
      <div className="dsh-ts-native-takeover-actions">
        <Button variant="primary" size="sm" disabled={busy} onClick={() => onSubmit(question.id, answers)}>
          提交回复
        </Button>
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
            : '未连接远端会话，请从左侧设备列表选择或重新连接。'}
        </p>
        <Button variant="outline" size="sm" onClick={returnToLocalConversation}>
          返回本地会话
        </Button>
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
  device: ConnectedRemoteDevice
  active: ActiveRemoteSelection
}) {
  const [detail, setDetail] = useState<RemoteSessionDetail | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [promptText, setPromptText] = useState('')
  const [sending, setSending] = useState(false)
  const [busyControl, setBusyControl] = useState(false)
  const [toastMsg, setToastMsg] = useState<{ seq: number; text: string } | null>(null)
  const [commandMenuOpen, setCommandMenuOpen] = useState(false)
  const [permMenuOpen, setPermMenuOpen] = useState(false)
  const [modelMenuOpen, setModelMenuOpen] = useState(false)

  const scrollRef = useRef<HTMLDivElement | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const cardRef = useRef<HTMLDivElement | null>(null)
  const toastSeq = useRef(0)
  const composingRef = useRef(false)
  const live = useRef(true)

  const showToast = useCallback((text: string) => {
    toastSeq.current += 1
    setToastMsg({ seq: toastSeq.current, text })
  }, [])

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
      if (!live.current) return
      setDetail(next)
      setLoadError(null)
    } catch (err) {
      if (!live.current) return
      const msg = err instanceof Error ? err.message : String(err)
      setLoadError(msg)
      showToast(msg)
    }
  }, [active, showToast])

  useEffect(() => {
    setDetail(null)
    setLoadError(null)
    void loadSession()
  }, [loadSession])

  // Poll faster when running or awaiting approval/question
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

  // Auto-scroll to bottom when new events or interactions arrive
  useEffect(() => {
    const el = scrollRef.current
    if (el) {
      el.scrollTop = el.scrollHeight
    }
  }, [detail?.events.length, detail?.pendingApprovals.length, detail?.pendingQuestions.length])

  // Auto-grow textarea height smoothly like native DraftEditor (capped at 336px)
  useEffect(() => {
    const el = textareaRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, 336)}px`
  }, [promptText])

  // Focus composer on session switch just like local InputBar
  useEffect(() => {
    textareaRef.current?.focus({ preventScroll: true })
  }, [active.deviceId, active.sessionId])

  const handleSendText = useCallback(
    async (textToSend: string) => {
      const trimmed = textToSend.trim()
      if (!trimmed || sending) return
      setSending(true)
      try {
        await tailscaleApi.sendRemotePrompt(active.deviceId, active.sessionId, trimmed)
        setPromptText('')
        await loadSession()
        void refreshRcState()
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err))
      } finally {
        if (live.current) setSending(false)
      }
    },
    [active, sending, loadSession, showToast],
  )

  const handleCancel = useCallback(async () => {
    if (!live.current) return
    setBusyControl(true)
    try {
      await tailscaleApi.cancelRemoteSession(active.deviceId, active.sessionId)
      await loadSession()
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err))
    } finally {
      if (live.current) setBusyControl(false)
    }
  }, [active, loadSession, showToast])

  const handleSelectPermission = useCallback(
    async (preset: string) => {
      setPermMenuOpen(false)
      setBusyControl(true)
      try {
        await tailscaleApi.setRemoteSessionPermission(active.deviceId, active.sessionId, preset)
        await loadSession()
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err))
      } finally {
        if (live.current) setBusyControl(false)
      }
    },
    [active, loadSession, showToast],
  )

  const handleTogglePlan = useCallback(async () => {
    setBusyControl(true)
    try {
      const cmd = detail?.controls?.planActive ? '/plan off' : '/plan'
      await tailscaleApi.sendRemotePrompt(active.deviceId, active.sessionId, cmd)
      await loadSession()
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err))
    } finally {
      if (live.current) setBusyControl(false)
    }
  }, [active, detail?.controls?.planActive, loadSession, showToast])

  const handleSelectModel = useCallback(
    async (opt: RemoteModelOption) => {
      setModelMenuOpen(false)
      setBusyControl(true)
      try {
        await tailscaleApi.selectRemoteSessionModel(
          active.deviceId,
          active.sessionId,
          opt.provider,
          opt.id,
          detail?.controls?.model?.reasoningEffort,
        )
        await loadSession()
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err))
      } finally {
        if (live.current) setBusyControl(false)
      }
    },
    [active, detail?.controls?.model?.reasoningEffort, loadSession, showToast],
  )

  const handleDecideApproval = useCallback(
    async (approvalId: string, decision: 'allowed-once' | 'rejected') => {
      if (!live.current) return
      setBusyControl(true)
      try {
        await tailscaleApi.decideRemoteApproval(active.deviceId, approvalId, decision)
        await loadSession()
        void refreshRcState()
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err))
      } finally {
        if (live.current) setBusyControl(false)
      }
    },
    [active, loadSession, showToast],
  )

  const handleAnswerQuestion = useCallback(
    async (questionId: string, answers: Record<string, string | string[]>) => {
      if (!live.current) return
      setBusyControl(true)
      try {
        await tailscaleApi.answerRemoteQuestion(active.deviceId, questionId, answers)
        await loadSession()
        void refreshRcState()
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err))
      } finally {
        if (live.current) setBusyControl(false)
      }
    },
    [active, loadSession, showToast],
  )

  const controls = detail?.controls
  const permissionOptions =
    controls?.permissionOptions && controls.permissionOptions.length > 0
      ? controls.permissionOptions
      : DEFAULT_PERMISSION_OPTIONS
  const currentPermission = controls?.permissionPreset || permissionOptions[0]?.value || 'auto-review'
  const currentPermissionName = permissionLabel(
    currentPermission,
    permissionOptions.find((o) => o.value === currentPermission)?.name,
  )
  const planActive = Boolean(controls?.planActive)
  const modelOptions = controls?.modelOptions ?? []
  const currentModelId = controls?.model ? `${controls.model.provider}:${controls.model.model}` : undefined
  const currentModelLabel = useMemo(() => {
    if (!controls?.model) return null
    const match = modelOptions.find(
      (m) => m.provider === controls.model?.provider && m.id === controls.model?.model,
    )
    const base = match?.name || controls.model.model
    return controls.model.reasoningEffort ? `${base} · ${controls.model.reasoningEffort}` : base
  }, [controls?.model, modelOptions])

  const commandMenuItems = useMemo<MenuEntry[]>(
    () => [
      {
        id: 'plan',
        label: planActive ? '退出计划模式 (/plan off)' : '进入计划模式 (/plan)',
        icon: <IconPlanOutlineRegular size={16} />,
      },
      {
        id: 'compact',
        label: '压缩上下文 (/compact)',
        icon: <IconSparkleRegular size={16} />,
      },
    ],
    [planActive],
  )

  const permissionMenuItems = useMemo<MenuEntry[]>(
    () =>
      permissionOptions.map((opt) => ({
        id: opt.value,
        label: permissionLabel(opt.value, opt.name),
        icon: <PermissionGlyph value={opt.value} surface="menu" />,
      })),
    [permissionOptions],
  )

  const modelMenuItems = useMemo<MenuEntry[]>(() => {
    const entries: MenuEntry[] = []
    let lastProvider = ''
    for (const opt of modelOptions) {
      if (opt.providerName !== lastProvider) {
        entries.push({ type: 'label', id: `prov-${opt.provider}`, text: opt.providerName })
        lastProvider = opt.providerName
      }
      entries.push({
        id: `${opt.provider}:${opt.id}`,
        label: opt.name,
      })
    }
    return entries
  }, [modelOptions])

  const { callNameById, toolCallEventIds } = useMemo(() => {
    const names = new Map<string, string>()
    const callIds = new Set<string>()
    for (const ev of detail?.events ?? []) {
      const data = (ev.data ?? {}) as Record<string, unknown>
      if (ev.type === 'tool/call') {
        const id = data.callId !== undefined ? String(data.callId) : undefined
        const name = typeof data.name === 'string' ? data.name : typeof data.toolName === 'string' ? data.toolName : ''
        if (id) {
          callIds.add(id)
          if (name) names.set(id, name)
        }
      } else if (ev.type === 'assistant/message') {
        const msg = data.message as Record<string, unknown> | undefined
        const content = data.content ?? msg?.content
        if (Array.isArray(content)) {
          for (const part of content) {
            if (!part || typeof part !== 'object') continue
            const block = part as Record<string, unknown>
            if (block.type === 'tool-call' || block.type === 'tool_use' || block.type === 'tool_call') {
              const id = block.id !== undefined ? String(block.id) : undefined
              const name = typeof block.name === 'string' ? block.name : ''
              if (id && name && !names.has(id)) names.set(id, name)
            }
          }
        }
      }
    }
    return { callNameById: names, toolCallEventIds: callIds }
  }, [detail?.events])

  const isRunning = Boolean(detail?.running)
  const isEmpty = promptText.trim() === ''
  const primaryStops = isRunning && isEmpty
  const primaryDisabled = sending || (!primaryStops && isEmpty)
  const hasPendingInteractions =
    (detail?.pendingApprovals.length ?? 0) > 0 || (detail?.pendingQuestions.length ?? 0) > 0
  const isHero = detail !== null && detail.events.length === 0 && !hasPendingInteractions

  return (
    <div className="dsh-ts-conv-root" data-phase={isHero ? 'hero' : 'active'}>
      {/* Native ConversationHeader structure (matches ConversationRoot.module.css) */}
      <header className="dsh-ts-conv-header" data-window-drag="">
        <div className="dsh-ts-conv-title-row">
          <div className="dsh-ts-conv-crumbs">
            <span className="dsh-ts-conv-device-pill">
              <DeviceIcon icon={device.icon} os={device.os} name={device.name} size={14} />
              <span>{device.name}</span>
            </span>
            {active.projectTitle && (
              <>
                <span className="dsh-ts-conv-crumb-sep">/</span>
                <span className="dsh-ts-conv-crumb">{active.projectTitle}</span>
              </>
            )}
            <span className="dsh-ts-conv-crumb-sep">/</span>
            <span className="dsh-ts-conv-crumb dsh-ts-conv-crumb-current">
              {detail?.title ?? active.sessionId.slice(0, 8)}
            </span>
          </div>
          <div className="dsh-ts-conv-header-right">
            {isRunning && (
              <span className="dsh-ts-conv-running-indicator" title="远端执行中">
                <StateDot state="ongoing" />
              </span>
            )}
          </div>
        </div>
      </header>

      {/* Scrollable transcript + sticky native composer seat */}
      <div ref={scrollRef} className={isHero ? 'dsh-ts-conv-scroll dsh-ts-conv-scroll-hero' : 'dsh-ts-conv-scroll'}>
        {!isHero && (
          <div className="dsh-ts-chat-column">
            {!detail ? (
              loadError ? (
                <div className="dsh-ts-error">加载远端会话失败：{loadError}</div>
              ) : (
                <div className="dsh-ts-conv-loading">
                  <StateDot state="ongoing" />
                </div>
              )
            ) : (
              detail.events.map((item) => (
                <SessionEventView
                  key={`${item.seq}-${item.type}`}
                  item={item}
                  callNameById={callNameById}
                  toolCallEventIds={toolCallEventIds}
                />
              ))
            )}
          </div>
        )}

        {/* Composer Seat: identical geometry, tokens, and controls as native DSH InputBar */}
        <div className={isHero ? 'dsh-ts-composer-seat dsh-ts-composer-seat-hero' : 'dsh-ts-composer-seat'}>
          {isHero && (
            <div className="dsh-ts-hero-heading">
              <div className="dsh-ts-hero-title">在 {device.name} 上开始对话</div>
              {active.projectTitle && <div className="dsh-ts-hero-sub">{active.projectTitle}</div>}
            </div>
          )}

          {hasPendingInteractions && (
            <div className="dsh-ts-composer-takeover-stack">
              {detail?.pendingApprovals.map((ap) => (
                <ApprovalCard
                  key={ap.id}
                  approval={ap}
                  busy={busyControl}
                  onDecide={(id, dec) => void handleDecideApproval(id, dec)}
                />
              ))}
              {detail?.pendingQuestions.map((q) => (
                <QuestionCard
                  key={q.id}
                  question={q}
                  busy={busyControl}
                  onSubmit={(id, ans) => void handleAnswerQuestion(id, ans)}
                />
              ))}
            </div>
          )}

          <div className={isHero ? 'dsh-ts-input-root dsh-ts-input-hero' : 'dsh-ts-input-root'}>
            <div ref={cardRef} className="dsh-ts-input-card">
              <div className="dsh-ts-input-scroll">
                <div className="dsh-ts-input-grow">
                  <textarea
                    ref={textareaRef}
                    rows={1}
                    className="dsh-ts-input-editable"
                    placeholder={
                      planActive
                        ? '计划模式：描述你想让远端先制定方案的任务…'
                        : isHero
                          ? '输入消息，按 Enter 发送…'
                          : '继续对话…'
                    }
                    value={promptText}
                    disabled={sending}
                    onChange={(e) => setPromptText(e.target.value)}
                    onCompositionStart={() => {
                      composingRef.current = true
                    }}
                    onCompositionEnd={() => {
                      composingRef.current = false
                    }}
                    onKeyDown={(e) => {
                      if (
                        e.key === 'Enter' &&
                        !e.shiftKey &&
                        !composingRef.current &&
                        !e.nativeEvent.isComposing &&
                        e.keyCode !== 229
                      ) {
                        e.preventDefault()
                        if (!isEmpty && !sending) {
                          void handleSendText(promptText)
                        }
                      }
                    }}
                  />
                </div>
              </div>

              <div className="dsh-ts-input-row">
                <div className="dsh-ts-input-tools">
                  {/* Native + command launcher */}
                  <Menu
                    open={commandMenuOpen}
                    onClose={() => setCommandMenuOpen(false)}
                    side="top"
                    align="start"
                    portal
                    items={commandMenuItems}
                    onSelect={(id) => {
                      setCommandMenuOpen(false)
                      if (id === 'plan') {
                        void handleTogglePlan()
                      } else if (id === 'compact') {
                        void handleSendText('/compact')
                      }
                    }}
                    anchor={
                      <Tooltip label="命令" side="top" delayMs={500} portal>
                        <button
                          type="button"
                          className="dsh-ts-input-add"
                          aria-label="命令"
                          aria-haspopup="menu"
                          aria-expanded={commandMenuOpen}
                          disabled={sending || busyControl}
                          onClick={() => setCommandMenuOpen((v) => !v)}
                        >
                          <IconPlusOutlineMedium size={14} />
                        </button>
                      </Tooltip>
                    }
                  />

                  <div className="dsh-ts-input-modes">
                    {/* Native-identical Permission Preset selector */}
                    <Menu
                      open={permMenuOpen}
                      onClose={() => setPermMenuOpen(false)}
                      side="top"
                      align="start"
                      portal
                      selectedId={currentPermission}
                      items={permissionMenuItems}
                      onSelect={(id) => void handleSelectPermission(id)}
                      anchor={
                        <button
                          type="button"
                          className="dsh-ts-chip-trigger"
                          aria-haspopup="menu"
                          aria-expanded={permMenuOpen}
                          disabled={sending || busyControl}
                          onClick={() => setPermMenuOpen((v) => !v)}
                        >
                          <span className="dsh-ts-chip-icon" aria-hidden="true">
                            <PermissionGlyph value={currentPermission} surface="trigger" />
                          </span>
                          <span className="dsh-ts-chip-label">{currentPermissionName}</span>
                          <span
                            className={`dsh-ts-chip-chevron ${permMenuOpen ? 'dsh-ts-chip-chevron-open' : ''}`}
                            aria-hidden="true"
                          >
                            <IconChevronDownOutlineRegular size={12} />
                          </span>
                        </button>
                      }
                    />

                    {/* Native-identical Plan Mode chip (shown when active, click to exit) */}
                    {planActive && (
                      <button
                        type="button"
                        className="dsh-ts-plan-chip"
                        title="点击退出计划模式"
                        disabled={sending || busyControl}
                        onClick={() => void handleTogglePlan()}
                      >
                        <span className="dsh-ts-plan-glyph" aria-hidden="true">
                          <IconPlanOutlineRegular className="dsh-ts-plan-rest" size={14} />
                          <IconCloseCircleFillRegular className="dsh-ts-plan-hover" size={14} />
                        </span>
                        <span>计划模式</span>
                      </button>
                    )}
                  </div>
                </div>

                <div className="dsh-ts-input-trailing">
                  {/* Native-identical Model Selector when remote host provides model catalog */}
                  {currentModelLabel && (
                    <Menu
                      open={modelMenuOpen}
                      onClose={() => setModelMenuOpen(false)}
                      side="top"
                      align="end"
                      portal
                      selectedId={currentModelId}
                      items={modelMenuItems}
                      onSelect={(id) => {
                        const opt = modelOptions.find((m) => `${m.provider}:${m.id}` === id)
                        if (opt) void handleSelectModel(opt)
                      }}
                      anchor={
                        <button
                          type="button"
                          className="dsh-ts-chip-trigger"
                          aria-haspopup="menu"
                          aria-expanded={modelMenuOpen}
                          disabled={sending || busyControl || modelOptions.length === 0}
                          onClick={() => setModelMenuOpen((v) => !v)}
                        >
                          <span className="dsh-ts-chip-icon" aria-hidden="true">
                            <IconDataOutlineRegular size={15} />
                          </span>
                          <span className="dsh-ts-chip-label">{currentModelLabel}</span>
                          {modelOptions.length > 0 && (
                            <span
                              className={`dsh-ts-chip-chevron ${modelMenuOpen ? 'dsh-ts-chip-chevron-open' : ''}`}
                              aria-hidden="true"
                            >
                              <IconChevronDownOutlineRegular size={12} />
                            </span>
                          )}
                        </button>
                      }
                    />
                  )}

                  {/* Separate Stop button when running AND user has typed a queued message */}
                  {isRunning && !primaryStops && (
                    <Tooltip label="停止生成" side="top" delayMs={500} portal>
                      <button
                        type="button"
                        className="dsh-ts-input-primary"
                        aria-label="停止生成"
                        disabled={busyControl}
                        onClick={() => void handleCancel()}
                      >
                        <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
                          <rect x="3" y="3" width="10" height="10" rx="3" fill="currentColor" />
                        </svg>
                      </button>
                    </Tooltip>
                  )}

                  {/* Primary circular Send / Stop button — exact InputBar.tsx SVG & tokens */}
                  <Tooltip label={primaryStops ? '停止生成' : '发送'} side="top" delayMs={500} disabled={primaryDisabled} portal>
                    <button
                      type="button"
                      className="dsh-ts-input-primary"
                      aria-label={primaryStops ? '停止生成' : '发送'}
                      aria-busy={sending}
                      data-sending={sending ? '' : undefined}
                      disabled={primaryDisabled}
                      onClick={() => {
                        if (primaryStops) {
                          void handleCancel()
                        } else {
                          void handleSendText(promptText)
                        }
                      }}
                    >
                      {primaryStops ? (
                        <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
                          <rect x="3" y="3" width="10" height="10" rx="3" fill="currentColor" />
                        </svg>
                      ) : sending ? (
                        <svg className="dsh-ts-sending-spinner" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
                          <circle
                            cx="8"
                            cy="8"
                            r="6"
                            fill="none"
                            stroke="currentColor"
                            strokeOpacity="0.35"
                            strokeWidth="2"
                          />
                          <path
                            d="M8 2a6 6 0 0 1 6 6"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="2"
                            strokeLinecap="round"
                          />
                        </svg>
                      ) : (
                        <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
                          <path
                            d="M8.3125 0.980183C8.66767 1.0531 8.97902 1.20418 9.2627 1.43233C9.48724 1.61297 9.73029 1.85793 9.97949 2.10714L14.707 6.83468L13.293 8.24874L9 3.95577V15.0417H7V3.95577L2.70703 8.24874L1.29297 6.83468L6.02051 2.10714C6.26971 1.85793 6.51277 1.61297 6.7373 1.43233C6.97662 1.23986 7.28445 1.04402 7.6875 0.980183C7.8973 0.947006 8.1031 0.95516 8.3125 0.980183Z"
                            fill="currentColor"
                          />
                        </svg>
                      )}
                    </button>
                  </Tooltip>
                </div>
              </div>
            </div>
            <div className="dsh-ts-input-dock" />
          </div>
        </div>
      </div>

      {toastMsg && (
        <Toast key={toastMsg.seq} text={toastMsg.text} anchor={cardRef.current} onDone={() => setToastMsg(null)} />
      )}
    </div>
  )
}
