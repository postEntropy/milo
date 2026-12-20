import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent } from 'react'

type Placement = 'bottom-start' | 'bottom-end' | 'top-end'

/**
 * Shared portal positioning, outside-click dismissal, Escape restoration, and
 * arrow-key navigation for floating menus (Sources, MessageMenu, SessionRow).
 */
export function useFloatingMenu({
  open,
  onClose,
  placement = 'bottom-end',
  offset = 6,
  margin = 10,
}: {
  open: boolean
  onClose(): void
  placement?: Placement
  offset?: number
  margin?: number
}) {
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const [style, setStyle] = useState<CSSProperties | null>(null)

  const place = useCallback((): void => {
    const trigger = triggerRef.current
    const menu = menuRef.current
    if (!trigger) return
    const rect = trigger.getBoundingClientRect()
    const menuWidth = menu?.offsetWidth ?? 200
    const menuHeight = menu?.offsetHeight ?? 180
    const vw = window.innerWidth
    const vh = window.innerHeight

    let left = placement === 'bottom-start' ? rect.left : rect.right - menuWidth
    left = Math.max(margin, Math.min(vw - menuWidth - margin, left))

    let top = placement === 'top-end' ? rect.top - menuHeight - offset : rect.bottom + offset
    if (placement !== 'top-end' && top + menuHeight > vh - margin && rect.top - menuHeight - offset >= margin) {
      top = rect.top - menuHeight - offset
    } else if (placement === 'top-end' && top < margin && rect.bottom + menuHeight + offset <= vh - margin) {
      top = rect.bottom + offset
    }
    top = Math.max(margin, Math.min(vh - menuHeight - margin, top))

    setStyle({ position: 'fixed', top: `${Math.round(top)}px`, left: `${Math.round(left)}px` })
  }, [placement, offset, margin])

  useLayoutEffect(() => {
    if (!open) {
      setStyle(null)
      return
    }
    place()
    const raf = requestAnimationFrame(place)
    return () => cancelAnimationFrame(raf)
  }, [open, place])

  useEffect(() => {
    if (!open) return
    const focusFirst = requestAnimationFrame(() => {
      const first = menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]:not([disabled]), [role="option"]:not([disabled]), a[href]')
      first?.focus({ preventScroll: true })
    })
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target as Node
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return
      onClose()
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      onClose()
      triggerRef.current?.focus({ preventScroll: true })
    }
    const onMove = (): void => place()
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    window.addEventListener('resize', onMove)
    window.addEventListener('scroll', onMove, true)
    return () => {
      cancelAnimationFrame(focusFirst)
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('resize', onMove)
      window.removeEventListener('scroll', onMove, true)
    }
  }, [open, onClose, place])

  const onMenuKeyDown = useCallback((event: ReactKeyboardEvent): void => {
    const el = menuRef.current
    if (!el) return
    const items = [...el.querySelectorAll<HTMLElement>('[role="menuitem"]:not([disabled]), [role="option"]:not([disabled]), a[href]')]
    if (items.length === 0) return
    const current = items.indexOf(document.activeElement as HTMLElement)
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      items[(current + 1) % items.length]?.focus()
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      items[(current - 1 + items.length) % items.length]?.focus()
    } else if (event.key === 'Home') {
      event.preventDefault()
      items[0]?.focus()
    } else if (event.key === 'End') {
      event.preventDefault()
      items[items.length - 1]?.focus()
    }
  }, [])

  return { triggerRef, menuRef, style, onMenuKeyDown }
}
