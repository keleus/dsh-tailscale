import { useSyncExternalStore } from 'react'
import type { RemoteControlStateSnapshot } from '../types.js'
import { tailscaleApi } from './api.js'

export interface ActiveRemoteSelection {
  deviceId: string
  sessionId: string
  projectTitle?: string
}

export interface RemoteClientState {
  rc: RemoteControlStateSnapshot | null
  active: ActiveRemoteSelection | null
  loading: boolean
  error: string | null
}

type Listener = () => void

let state: RemoteClientState = {
  rc: null,
  active: null,
  loading: false,
  error: null,
}

const listeners = new Set<Listener>()
let pollTimer: number | null = null
let refCount = 0
let openRemotePanelFn: (() => void) | null = null
let returnToLocalPanelFn: (() => void) | null = null
let openLocalSessionFn: ((sessionId: string) => void) | null = null

function notify(): void {
  for (const fn of listeners) {
    try {
      fn()
    } catch {
      // ignore subscriber errors
    }
  }
}

function setState(patch: Partial<RemoteClientState>): void {
  state = { ...state, ...patch }
  notify()
}

export function bindLayoutNavigation(callbacks: {
  openRemotePanel: () => void
  returnToLocal: () => void
}): () => void {
  openRemotePanelFn = callbacks.openRemotePanel
  returnToLocalPanelFn = callbacks.returnToLocal
  return () => {
    openRemotePanelFn = null
    returnToLocalPanelFn = null
  }
}

export function bindLocalSessionOpener(fn: (sessionId: string) => void): () => void {
  openLocalSessionFn = fn
  return () => {
    openLocalSessionFn = null
  }
}

export function openLocalSession(sessionId: string): void {
  setState({ active: null })
  returnToLocalPanelFn?.()
  openLocalSessionFn?.(sessionId)
}

export function selectRemoteSession(selection: ActiveRemoteSelection): void {
  setState({ active: selection })
  openRemotePanelFn?.()
}

export function clearRemoteSelection(): void {
  if (state.active !== null) {
    setState({ active: null })
  }
}

export function returnToLocalConversation(): void {
  setState({ active: null })
  returnToLocalPanelFn?.()
}

let revision = 0

export function setRcSnapshot(rc: RemoteControlStateSnapshot): void {
  revision++
  setState({ rc, error: null })
}

export async function refreshRcState(): Promise<RemoteControlStateSnapshot | null> {
  const current = ++revision
  try {
    const rc = await tailscaleApi.getRcState()
    if (current !== revision) return state.rc
    setState({ rc, error: null })
    return rc
  } catch (err) {
    setState({ error: err instanceof Error ? err.message : String(err) })
    return null
  }
}

function startPollingIfNeeded(): void {
  if (pollTimer !== null || typeof window === 'undefined') return
  void refreshRcState()
  pollTimer = window.setInterval(() => {
    void refreshRcState()
  }, 3_000)
}

function stopPollingIfUnused(): void {
  if (refCount > 0 || pollTimer === null || typeof window === 'undefined') return
  window.clearInterval(pollTimer)
  pollTimer = null
}

export function useRemoteControlStore(): RemoteClientState {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener)
      refCount++
      startPollingIfNeeded()
      return () => {
        listeners.delete(listener)
        refCount = Math.max(0, refCount - 1)
        stopPollingIfUnused()
      }
    },
    () => state,
    () => state,
  )
}
