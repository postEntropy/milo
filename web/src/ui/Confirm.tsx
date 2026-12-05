import { useEffect, useId, useRef, useState } from 'react'

export interface ConfirmOptions {
  title: string
  message: string
  confirmLabel?: string
  cancelLabel?: string
  tone?: 'default' | 'danger'
}

interface PendingConfirm {
  options: ConfirmOptions
  resolve: (confirmed: boolean) => void
}

type Listener = (pending: PendingConfirm | null) => void

let current: PendingConfirm | null = null
const listeners = new Set<Listener>()

function notify(): void {
  for (const listener of listeners) listener(current)
}

function settle(confirmed: boolean): void {
  const active = current
  if (!active) return
  current = null
  notify()
  active.resolve(confirmed)
}

/** Opens Milo's own confirmation dialog and resolves with the person's choice. */
export function confirm(options: ConfirmOptions): Promise<boolean> {
  if (current) {
    current.resolve(false)
    current = null
  }
  return new Promise<boolean>((resolve) => {
    current = { options, resolve }
    notify()
  })
}

/** Root host for imperative `confirm()` calls; mount once in `App`. */
export function ConfirmHost() {
  const [pending, setPending] = useState<PendingConfirm | null>(current)

  useEffect(() => {
    listeners.add(setPending)
    return () => {
      listeners.delete(setPending)
    }
  }, [])

  if (!pending) return null
  return <ConfirmDialog key={pending.options.title + pending.options.message} options={pending.options} onChoice={settle} />
}

function ConfirmDialog({ options, onChoice }: { options: ConfirmOptions; onChoice: (confirmed: boolean) => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const titleId = useId()
  const messageId = useId()

  useEffect(() => {
    const origin = document.activeElement
    const el = dialog.current
    if (el && !el.open) el.showModal()
    return () => {
      if (origin instanceof HTMLElement && origin.isConnected) origin.focus()
    }
  }, [])

  const tone = options.tone ?? 'default'

  return (
    <dialog
      ref={dialog}
      className="confirm-dialog"
      aria-labelledby={titleId}
      aria-describedby={messageId}
      onCancel={(event) => {
        event.preventDefault()
        onChoice(false)
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault()
          onChoice(false)
        }
      }}
      onClick={(event) => {
        if (event.target === dialog.current) onChoice(false)
      }}
    >
      <h2 id={titleId} className="confirm-title">{options.title}</h2>
      <p id={messageId} className="confirm-message">{options.message}</p>
      <div className="confirm-actions">
        <button className="button" type="button" onClick={() => onChoice(false)}>
          {options.cancelLabel ?? 'Cancel'}
        </button>
        <button className={`button ${tone === 'danger' ? 'danger' : 'primary'}`} type="button" onClick={() => onChoice(true)}>
          {options.confirmLabel ?? 'Continue'}
        </button>
      </div>
    </dialog>
  )
}
