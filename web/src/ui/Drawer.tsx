import { useEffect, useRef, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

const FOCUSABLE_SELECTOR = [
  'button:not([disabled])',
  'a[href]',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ')

/**
 * Shared accessible slide-over drawer used across Routines, Crew, and Skills.
 * Handles Escape, scrim click, Tab focus trapping, initial focus, and focus restoration.
 */
export function Drawer({
  label,
  titleId,
  className = '',
  closeLabel = 'Close',
  onClose,
  children,
}: {
  label?: string
  titleId?: string
  className?: string
  closeLabel?: string
  onClose(): void
  children: ReactNode
}) {
  const drawerRef = useRef<HTMLDivElement>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  useEffect(() => {
    const origin = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const el = drawerRef.current
    if (el) {
      const initial = el.querySelector<HTMLElement>('[data-autofocus]') ?? el.querySelector<HTMLElement>(FOCUSABLE_SELECTOR)
      ;(initial ?? el).focus({ preventScroll: true })
    }

    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        onCloseRef.current()
        return
      }
      if (event.key !== 'Tab' || !drawerRef.current) return
      const items = [...drawerRef.current.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)]
        .filter((node) => node.offsetParent !== null || node.getClientRects().length > 0)
      if (items.length === 0) {
        event.preventDefault()
        drawerRef.current.focus()
        return
      }
      const first = items[0]!
      const last = items[items.length - 1]!
      const active = document.activeElement as HTMLElement | null
      if (event.shiftKey) {
        if (!active || active === first || !drawerRef.current.contains(active)) {
          event.preventDefault()
          last.focus()
        }
      } else if (!active || active === last || !drawerRef.current.contains(active)) {
        event.preventDefault()
        first.focus()
      }
    }

    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      if (origin?.isConnected) origin.focus({ preventScroll: true })
    }
  }, [])

  return createPortal(
    <div className="routine-drawer-layer" role="dialog" aria-modal="true" aria-label={label} aria-labelledby={titleId}>
      <button className="routine-drawer-scrim" type="button" aria-label={closeLabel} tabIndex={-1} onClick={onClose} />
      <div className={`routine-drawer ${className}`.trim()} ref={drawerRef} tabIndex={-1}>
        {children}
      </div>
    </div>,
    document.body,
  )
}
