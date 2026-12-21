import { type TouchEvent, useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Icon } from './Icons.js'

export interface ImageViewerItem {
  src: string
  name: string
}

const SWIPE_THRESHOLD_PX = 48

/**
 * One or more pictures over the app, as large as the screen allows.
 *
 * When a group of pictures is passed, arrows, horizontal swipe, and filled
 * prev/next controls step through them without closing the viewer. It is drawn
 * on the document's own body, so nothing the app is made of can clip it.
 */
export function ImageViewer({
  src,
  name,
  items,
  initialIndex = 0,
  onClose,
}: {
  src?: string
  name?: string
  items?: ImageViewerItem[]
  initialIndex?: number
  onClose(): void
}) {
  const gallery = items && items.length > 0 ? items : src ? [{ src, name: name ?? '' }] : []
  const safeInitial = Math.min(Math.max(0, initialIndex), Math.max(0, gallery.length - 1))
  const [index, setIndex] = useState(safeInitial)
  const current = gallery[index] ?? gallery[0]
  const hasMultiple = gallery.length > 1
  const canPrev = index > 0
  const canNext = index < gallery.length - 1

  const closer = useRef<HTMLButtonElement>(null)
  /** Where the finger was before the picture came up: the way back is there. */
  const origin = useRef<HTMLElement | null>(null)
  /** Horizontal touch tracking for mobile swipe between pictures. */
  const touchStart = useRef<{ x: number; y: number } | null>(null)
  /** The picture is on its way out: the animation plays, and only then it is taken off. */
  const [closing, setClosing] = useState(false)
  const closedRef = useRef(false)
  const finishClose = useCallback((): void => {
    if (closedRef.current) return
    closedRef.current = true
    onClose()
  }, [onClose])
  const close = useCallback((): void => {
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      finishClose()
      return
    }
    setClosing(true)
  }, [finishClose])

  const prev = useCallback((): void => {
    setIndex((value) => (value > 0 ? value - 1 : value))
  }, [])

  const next = useCallback((): void => {
    setIndex((value) => (value < gallery.length - 1 ? value + 1 : value))
  }, [gallery.length])

  useEffect(() => {
    if (!closing) return
    const timer = window.setTimeout(finishClose, 260)
    return () => window.clearTimeout(timer)
  }, [closing, finishClose])

  useEffect(() => {
    if (!origin.current) origin.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        close()
        return
      }
      if (hasMultiple && event.key === 'ArrowLeft') {
        event.preventDefault()
        prev()
        return
      }
      if (hasMultiple && event.key === 'ArrowRight') {
        event.preventDefault()
        next()
        return
      }
      if (event.key === 'Tab') {
        event.preventDefault()
        closer.current?.focus()
      }
    }
    document.addEventListener('keydown', onKey)
    closer.current?.focus()
    return () => {
      document.removeEventListener('keydown', onKey)
      if (origin.current?.isConnected) origin.current.focus()
    }
  }, [close, hasMultiple, next, prev])

  const onTouchStart = (event: TouchEvent<HTMLDivElement>): void => {
    if (!hasMultiple || event.touches.length !== 1) {
      touchStart.current = null
      return
    }
    const touch = event.touches[0]
    if (!touch) return
    touchStart.current = { x: touch.clientX, y: touch.clientY }
  }

  const onTouchEnd = (event: TouchEvent<HTMLDivElement>): void => {
    if (!hasMultiple || !touchStart.current) return
    const touch = event.changedTouches[0]
    const start = touchStart.current
    touchStart.current = null
    if (!touch) return
    const dx = touch.clientX - start.x
    const dy = touch.clientY - start.y
    if (Math.abs(dx) < SWIPE_THRESHOLD_PX || Math.abs(dx) <= Math.abs(dy)) return
    if (dx < 0) next()
    else prev()
  }

  if (!current) return null

  return createPortal(
    <div
      className={`image-viewer${closing ? ' closing' : ''}`}
      role="dialog"
      aria-modal="true"
      aria-label={current.name}
      onAnimationEnd={(event) => { if (event.animationName === 'image-viewer-out') finishClose() }}
      onTouchStart={onTouchStart}
      onTouchEnd={onTouchEnd}
    >
      {/* The way out by the back of the picture. Out of the accessibility tree,
          so it is not announced twice: the X is the control a person reaches for. */}
      <button className="image-viewer-scrim" type="button" aria-hidden="true" tabIndex={-1} onClick={close} />
      {hasMultiple && (
        <div className="image-viewer-counter" aria-live="polite">
          {index + 1} / {gallery.length}
        </div>
      )}
      {hasMultiple && (
        <button
          className="image-viewer-nav is-prev"
          type="button"
          title="Previous picture"
          aria-label="Previous picture"
          disabled={!canPrev}
          onClick={prev}
        >
          <Icon name="chevron" size={18} />
        </button>
      )}
      <img key={current.src} className="image-viewer-img" src={current.src} alt={current.name} />
      {hasMultiple && (
        <button
          className="image-viewer-nav is-next"
          type="button"
          title="Next picture"
          aria-label="Next picture"
          disabled={!canNext}
          onClick={next}
        >
          <Icon name="chevron" size={18} />
        </button>
      )}
      <button ref={closer} className="image-viewer-x" type="button" title="Close" aria-label="Close" onClick={close}>
        <Icon name="x" size={16} />
      </button>
    </div>,
    document.body,
  )
}
