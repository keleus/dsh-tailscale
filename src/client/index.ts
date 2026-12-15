/**
 * Browser half of `dsh-tailscale`:
 * 1. `settings.section` — Tailscale P2P & Remote Control settings panel
 * 2. `sidebar.footer.action` — Multi-device & project/session tree in the left sidebar
 * 3. `main` (`key: 'tailscale-remote'`) — Full remote-control conversation & forwarded approval view
 * 4. `shell.overlay` — Floating approval card for incoming remote control requests
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots/client'
import { IncomingAuthOverlay } from './IncomingAuthOverlay.js'
import { en, zh, type TailscaleLocaleKey } from './locales.js'
import { RemoteSessionPanel } from './RemoteSessionPanel.js'
import { RemoteSidebarTree } from './RemoteSidebarTree.js'
import {
  bindLayoutNavigation,
  bindLocalSessionOpener,
  clearRemoteSelection,
} from './remote-store.js'
import { TailscaleSettings } from './TailscaleSettings.js'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** Embedded Tailscale P2P settings copy. */
    tailscaleP2p: TailscaleLocaleKey
  }
}

const REMOTE_MAIN_PANEL_ID = 'tailscale-remote' as MainPanelId

export const inject = ['slots', 'locale']

export function apply(ctx: Context): void {
  const t = ctx.locale.bind('tailscaleP2p')

  ctx.effect(
    () => ctx.locale.register('tailscaleP2p', { en, zh }),
    'dsh-tailscale: locale dictionaries',
  )

  // Bind main-panel switching & active panel observation when `layout` service is present
  ctx.inject(['layout'], (scope) => {
    scope.effect(
      () => {
        const unbind = bindLayoutNavigation({
          openRemotePanel: () => {
            try {
              scope.layout.selectPanel(REMOTE_MAIN_PANEL_ID)
            } catch {
              // Panel may not be mounted yet
            }
          },
          returnToLocal: () => {
            try {
              scope.layout.selectPanel(null)
            } catch {
              // ignore
            }
          },
        })

        // Clear remote session highlight whenever user switches to local conversation or another panel
        const panelInfo = (
          scope.layout as unknown as {
            panelInfo?: {
              getSnapshot?: () => { activePanelId?: string | null }
              subscribe?: (fn: () => void) => () => void
            }
          }
        ).panelInfo
        const unsubPanel = panelInfo?.subscribe?.(() => {
          const activeId = panelInfo.getSnapshot?.()?.activePanelId
          if (activeId !== REMOTE_MAIN_PANEL_ID) {
            clearRemoteSelection()
          }
        })

        return () => {
          unsubPanel?.()
          unbind()
        }
      },
      'dsh-tailscale: layout navigation bridge',
    )
  })

  // Optional bridge to open newly created local scratch ("无项目") sessions directly in DSH's native Conversation view
  ctx.inject(['uiWorkspace'] as never, (scope) => {
    const uiWorkspace = (
      scope as unknown as {
        uiWorkspace?: { openSession?: (sessionId: string) => void }
      }
    ).uiWorkspace
    if (!uiWorkspace?.openSession) return
    scope.effect(
      () =>
        bindLocalSessionOpener((sessionId) => {
          try {
            uiWorkspace.openSession?.(sessionId)
          } catch {
            // ignore
          }
        }),
      'dsh-tailscale: local session opener bridge',
    )
  })

  // 1. Settings → Tailscale P2P (and Plugins detail page)
  ctx.slots.inject('settings.section', () =>
    ctx.slots.register(
      {
        name: 'settings.section',
        id: 'tailscale',
        order: 26,
        locale: 'tailscaleP2p',
        label: () => t('title'),
      },
      TailscaleSettings,
    ),
  )

  // 2. Left Sidebar → Remote Devices + Projects + Sessions tree
  ctx.slots.inject('sidebar.footer.action', () =>
    ctx.slots.register(
      {
        name: 'sidebar.footer.action',
        id: 'tailscale-remote-devices',
        order: 10,
      },
      RemoteSidebarTree,
    ),
  )

  // 3. Center Main Column → Remote Control Conversation & Approval Panel
  ctx.slots.inject('main', () =>
    ctx.slots.register(
      {
        name: 'main',
        key: REMOTE_MAIN_PANEL_ID,
      },
      RemoteSessionPanel,
    ),
  )

  // 4. Global Floating Overlay → Incoming Remote Control Authorization Approval
  ctx.slots.inject('shell.overlay', () =>
    ctx.slots.register(
      {
        name: 'shell.overlay',
        id: 'tailscale-remote-auth',
      },
      IncomingAuthOverlay,
    ),
  )
}
