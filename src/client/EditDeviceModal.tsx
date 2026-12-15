import { useEffect, useMemo, useState } from 'react'
import {
  Button,
  IconChevronsUpDownOutlineRegular,
  Menu,
  Modal,
  type MenuEntry,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { DeviceIconId } from '../types.js'
import { DEVICE_ICON_OPTIONS, DeviceIcon, deviceIconLabel } from './DeviceIcons.js'

export interface EditDeviceModalTarget {
  kind: 'local' | 'remote'
  deviceId?: string
  url?: string
  name: string
  icon: DeviceIconId
  os?: string
}

export interface EditDeviceModalProps {
  target: EditDeviceModalTarget | null
  busy?: boolean
  onClose: () => void
  onSave: (patch: { name: string; icon: DeviceIconId }) => Promise<void> | void
  onRemove?: () => Promise<void> | void
}

/**
 * Rex-inspired Edit Device modal built on DSH native `<Modal>`, `<Menu>`, and `<Button>`.
 * Works for both the local device profile and any connected/saved remote device.
 */
export function EditDeviceModal({ target, busy = false, onClose, onSave, onRemove }: EditDeviceModalProps) {
  const [name, setName] = useState('')
  const [icon, setIcon] = useState<DeviceIconId>('auto')
  const [iconMenuOpen, setIconMenuOpen] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!target) return
    setName(target.name)
    setIcon(target.icon || 'auto')
    setIconMenuOpen(false)
    setError(null)
  }, [target])

  const iconMenuItems = useMemo<MenuEntry[]>(
    () =>
      DEVICE_ICON_OPTIONS.map((opt) => ({
        id: opt.id,
        label: opt.label,
        icon: <DeviceIcon icon={opt.id} os={target?.os} name={name || target?.name} size={16} />,
      })),
    [target?.os, target?.name, name],
  )

  if (!target) return null

  const title = target.kind === 'local' ? '编辑本机设备' : '编辑远端设备'
  const subtitle =
    target.kind === 'local'
      ? '名称与图标会显示在本机侧边栏，并作为默认标识提供给连接本机的设备。'
      : '更改仅保存在本机。'

  const handleSubmit = async () => {
    setError(null)
    try {
      await onSave({ name: name.trim(), icon })
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  return (
    <Modal
      open
      headless
      title={title}
      onClose={onClose}
      className="dsh-ts-edit-modal"
    >
      <div className="dsh-ts-edit-sheet">
        <div className="dsh-ts-edit-head">
          <div className="dsh-ts-edit-head-icon">
            <DeviceIcon icon={icon} os={target.os} name={name || target.name} size={26} />
          </div>
          <div className="dsh-ts-edit-head-text">
            <h3 className="dsh-ts-edit-title">{title}</h3>
            <p className="dsh-ts-edit-sub">{subtitle}</p>
          </div>
        </div>

        {error && (
          <div className="dsh-ts-error" role="alert">
            {error}
          </div>
        )}

        <div className="dsh-ts-edit-section-label">设备信息</div>
        <div className="dsh-ts-edit-group">
          {target.url && (
            <div className="dsh-ts-edit-row">
              <span className="dsh-ts-edit-label">地址</span>
              <input
                type="text"
                className="dsh-ts-edit-input dsh-ts-edit-input-readonly"
                value={target.url}
                readOnly
              />
            </div>
          )}

          <div className="dsh-ts-edit-row">
            <label className="dsh-ts-edit-label" htmlFor="dsh-ts-edit-device-name">
              名称
            </label>
            <input
              id="dsh-ts-edit-device-name"
              data-modal-autofocus
              type="text"
              className="dsh-ts-edit-input"
              placeholder={target.kind === 'local' ? '例如：MacBook Pro' : '例如：Mac mini'}
              value={name}
              disabled={busy}
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                  e.preventDefault()
                  void handleSubmit()
                }
              }}
            />
          </div>

          <div className="dsh-ts-edit-row">
            <span className="dsh-ts-edit-label">图标</span>
            <div className="dsh-ts-edit-icon-picker">
              <Menu
                open={iconMenuOpen}
                onClose={() => setIconMenuOpen(false)}
                side="bottom"
                align="end"
                portal
                selectedId={icon}
                items={iconMenuItems}
                onSelect={(id) => {
                  setIcon(id as DeviceIconId)
                  setIconMenuOpen(false)
                }}
                anchor={
                  <button
                    type="button"
                    className="dsh-ts-edit-icon-trigger"
                    aria-haspopup="menu"
                    aria-expanded={iconMenuOpen}
                    disabled={busy}
                    onClick={() => setIconMenuOpen((v) => !v)}
                  >
                    <DeviceIcon icon={icon} os={target.os} name={name || target.name} size={16} />
                    <span>{deviceIconLabel(icon)}</span>
                    <span className="dsh-ts-edit-icon-arrows" aria-hidden="true">
                      <IconChevronsUpDownOutlineRegular size={13} />
                    </span>
                  </button>
                }
              />
            </div>
          </div>
        </div>

        <div className="dsh-ts-edit-footer">
          <div>
            {target.kind === 'remote' && onRemove && (
              <button
                type="button"
                className="dsh-ts-btn dsh-ts-btn-danger"
                disabled={busy}
                onClick={() => {
                  void Promise.resolve(onRemove()).then(() => onClose())
                }}
              >
                移除设备…
              </button>
            )}
          </div>
          <div className="dsh-ts-row">
            <Button variant="outline" size="sm" disabled={busy} onClick={onClose}>
              取消
            </Button>
            <Button variant="primary" size="sm" disabled={busy} onClick={() => void handleSubmit()}>
              保存
            </Button>
          </div>
        </div>
      </div>
    </Modal>
  )
}
