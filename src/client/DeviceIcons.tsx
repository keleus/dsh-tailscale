import type { DeviceIconId } from '../types.js'

export interface DeviceIconOption {
  id: DeviceIconId
  label: string
}

export const DEVICE_ICON_OPTIONS: readonly DeviceIconOption[] = [
  { id: 'auto', label: '自动识别' },
  { id: 'mac-mini', label: 'Mac mini' },
  { id: 'macbook', label: 'MacBook' },
  { id: 'desktop', label: '台式机' },
  { id: 'windows', label: 'Windows' },
  { id: 'linux', label: 'Linux' },
  { id: 'server', label: '服务器' },
  { id: 'apple', label: 'Apple' },
]

export function deviceIconLabel(icon: DeviceIconId | undefined): string {
  return DEVICE_ICON_OPTIONS.find((o) => o.id === (icon ?? 'auto'))?.label ?? '自动识别'
}

function resolveEffectiveIcon(icon: DeviceIconId | undefined, os?: string, name?: string): Exclude<DeviceIconId, 'auto'> {
  if (icon && icon !== 'auto') return icon
  const lowerName = (name ?? '').toLowerCase()
  const lowerOs = (os ?? '').toLowerCase()
  if (lowerName.includes('mini')) return 'mac-mini'
  if (lowerName.includes('macbook') || lowerName.includes('laptop')) return 'macbook'
  if (lowerOs.includes('mac') || lowerOs.includes('darwin')) return 'apple'
  if (lowerOs.includes('win')) return 'windows'
  if (lowerOs.includes('linux')) return 'linux'
  return 'desktop'
}

export function DeviceIcon({
  icon,
  os,
  name,
  size = 15,
  className = 'dsh-ts-sb-icon',
}: {
  icon?: DeviceIconId
  os?: string
  name?: string
  size?: number
  className?: string
}) {
  const effective = resolveEffectiveIcon(icon, os, name)

  switch (effective) {
    case 'mac-mini':
      // Sleek Mac mini chassis (matching Rex's minimalist rounded box with front ports & LEDs)
      return (
        <svg
          className={className}
          viewBox="0 0 20 20"
          width={size}
          height={size}
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <rect x="2" y="6.2" width="16" height="7.6" rx="2.2" />
          <path d="M5.2 10h0.1M7.3 10h0.1" strokeWidth="1.8" />
          <circle cx="13.2" cy="10" r="0.8" fill="currentColor" stroke="none" />
          <circle cx="15.3" cy="10" r="0.8" fill="currentColor" stroke="none" />
        </svg>
      )

    case 'macbook':
      return (
        <svg
          className={className}
          viewBox="0 0 20 20"
          width={size}
          height={size}
          fill="none"
          stroke="currentColor"
          strokeWidth="1.45"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <rect x="3.5" y="4" width="13" height="9" rx="1.5" />
          <path d="M1.8 15h16.4" strokeWidth="1.6" />
        </svg>
      )

    case 'desktop':
      return (
        <svg
          className={className}
          viewBox="0 0 20 20"
          width={size}
          height={size}
          fill="none"
          stroke="currentColor"
          strokeWidth="1.45"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <rect x="2.5" y="3.2" width="15" height="10.2" rx="1.8" />
          <path d="M7 16.6h6M10 13.4v3.2" />
        </svg>
      )

    case 'windows':
      return (
        <svg
          className={className}
          viewBox="0 0 16 16"
          width={size}
          height={size}
          fill="currentColor"
          aria-hidden="true"
        >
          <rect x="2" y="2" width="5.3" height="5.3" rx="0.9" />
          <rect x="8.7" y="2" width="5.3" height="5.3" rx="0.9" />
          <rect x="2" y="8.7" width="5.3" height="5.3" rx="0.9" />
          <rect x="8.7" y="8.7" width="5.3" height="5.3" rx="0.9" />
        </svg>
      )

    case 'linux':
      return (
        <svg
          className={className}
          viewBox="0 0 20 20"
          width={size}
          height={size}
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <rect x="2.5" y="3.5" width="15" height="13" rx="2.2" />
          <path d="M6.2 8.2 8.8 10.5 6.2 12.8M10.8 12.8h3" />
        </svg>
      )

    case 'server':
      return (
        <svg
          className={className}
          viewBox="0 0 20 20"
          width={size}
          height={size}
          fill="none"
          stroke="currentColor"
          strokeWidth="1.45"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <rect x="3" y="3.5" width="14" height="5.5" rx="1.5" />
          <rect x="3" y="11" width="14" height="5.5" rx="1.5" />
          <circle cx="6.2" cy="6.25" r="0.85" fill="currentColor" stroke="none" />
          <circle cx="6.2" cy="13.75" r="0.85" fill="currentColor" stroke="none" />
          <path d="M10.5 6.25h3.5M10.5 13.75h3.5" />
        </svg>
      )

    case 'apple':
    default:
      return (
        <svg
          className={className}
          viewBox="0 0 16 16"
          width={size}
          height={size}
          fill="currentColor"
          aria-hidden="true"
        >
          <path d="M11.182 8.27c-.015-1.56 1.275-2.31 1.333-2.347-.727-1.062-1.857-1.208-2.257-1.224-.959-.098-1.874.565-2.36.565-.487 0-1.239-.551-2.036-.536-1.048.015-2.014.61-2.553 1.547-1.09 1.89-.278 4.688.783 6.22.519.749 1.137 1.592 1.949 1.562.782-.031 1.078-.506 2.023-.506.946 0 1.212.506 2.037.49.842-.016 1.375-.765 1.89-1.516.596-.871.842-1.714.856-1.758-.018-.008-1.64-.63-1.656-2.501zM9.644 3.686c.431-.522.722-1.249.643-1.972-.622.025-1.375.414-1.82.936-.399.461-.748 1.201-.654 1.91.693.054 1.4-.352 1.831-.874z" />
        </svg>
      )
  }
}
