import { useCallback, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react'
import { Icon } from './Icons.js'

export type Choice = {
  value: string
  /** What the row and the trigger read. */
  label: string
  /** A short measure that belongs to the label, e.g. how much a model holds. */
  badge?: string
  /** Compact details for choices such as model input capabilities. */
  meta?: ReactNode
  /** Shown inert and skipped on selection when unavailable. */
  disabled?: boolean
}

/**
 * The app's own dropdown: a filled trigger that opens a list, with a filter once
 * the list is long enough to want one. It stands in for the native `<select>` so
 * every menu in the product looks and behaves the same — the composer's model
 * picker included, which is this wearing a pill.
 */
export function Select({
  id,
  value,
  choices,
  onChange,
  label,
  className = '',
  searchFrom = 8,
  note,
  icon,
  leading,
  caret = true,
  triggerLabel,
  filterExtra,
  foot,
  body,
  onOpen,
  onClose,
  disabled = false,
}: {
  id?: string
  value: string
  choices: Choice[]
  onChange(value: string): void
  /** What the list is called, read out when it opens. */
  label: string
  /** Extra class for the trigger, where it is not a plain field. */
  className?: string
  /** How many entries before the filter appears. */
  searchFrom?: number
  /** What to say instead of the list when there is nothing to show. */
  note?: ReactNode
  /** A mark to lead the trigger with, where the trigger is a pill. */
  icon?: Parameters<typeof Icon>[0]['name']
  /** Custom leading node (such as a provider mark) in place of a static icon. */
  leading?: ReactNode
  /** A caret says a control opens something; only where there is no room for it. */
  caret?: boolean
  /** What the trigger reads, when the chosen row's own label is not it. */
  triggerLabel?: string
  /**
   * A control that lives in the filter row, at its end — e.g. the composer's
   * provider select, sharing the row with the search. It brings the row with it
   * even when the list is short enough to have no filter of its own.
   */
  filterExtra?: ReactNode
  /**
   * Content pinned at the foot of the menu, under the scrolling rows — where a
   * control that belongs to the same panel lives, e.g. the composer's reasoning
   * slider under the model list, whichever way the panel is drawn.
   */
  foot?: ReactNode
  /**
   * The menu's own body, in place of the rows — for a list that is not one list,
   * e.g. the composer's model picker, whose providers and models are two panes.
   * It brings its own filter, so this component's rows and their filter are left
   * out entirely: there is never a second search box. It is handed the way to
   * close the panel, because a body that chooses something is done with the menu
   * — the rows get that for free from `pick`.
   */
  body?: (close: () => void) => ReactNode
  onOpen?(): void
  onClose?(): void
  disabled?: boolean
}) {
  const [open, setOpen] = useState(false)
  const [filter, setFilter] = useState('')
  const [highlight, setHighlight] = useState(0)
  const box = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const search = useRef<HTMLInputElement>(null)
  const optionsRef = useRef<HTMLDivElement>(null)

  const current = choices.find((choice) => choice.value === value)
  const query = filter.trim().toLowerCase()
  const shown = query
    ? choices.filter((choice) => `${choice.value} ${choice.label}`.toLowerCase().includes(query))
    : choices

  const close = useCallback((): void => {
    setOpen(false)
    onClose?.()
  }, [onClose])

  useEffect(() => {
    if (!open) return
    if (search.current) {
      search.current.focus()
    } else if (!body) {
      const selected = optionsRef.current?.querySelector<HTMLElement>('[aria-selected="true"], [role="option"]')
      selected?.focus({ preventScroll: true })
    }
    const onDown = (event: MouseEvent): void => {
      if (!box.current?.contains(event.target as Node)) close()
    }
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      close()
      trigger.current?.focus()
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open, close, body])

  useEffect(() => {
    if (!open || body) return
    const active = optionsRef.current?.children[highlight]
    if (active instanceof HTMLElement) active.scrollIntoView({ block: 'nearest' })
  }, [open, body, highlight])

  function expand(): void {
    setFilter('')
    setHighlight(Math.max(0, choices.findIndex((choice) => choice.value === value)))
    setOpen(true)
    onOpen?.()
  }

  function pick(next: string): void {
    const choice = choices.find((item) => item.value === next)
    if (choice?.disabled) return
    onChange(next)
    close()
    trigger.current?.focus()
  }

  /** One keyboard model for the whole widget, whether the filter has the focus. */
  function key(event: ReactKeyboardEvent): void {
    if (!open) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      setHighlight((at) => {
        const step = event.key === 'ArrowDown' ? 1 : -1
        return (at + step + shown.length) % Math.max(shown.length, 1)
      })
      return
    }
    if (event.key === 'Home') {
      event.preventDefault()
      setHighlight(0)
      return
    }
    if (event.key === 'End') {
      event.preventDefault()
      setHighlight(Math.max(shown.length - 1, 0))
      return
    }
    if (event.key === 'Enter' && shown[highlight] && !shown[highlight].disabled) {
      event.preventDefault()
      pick(shown[highlight].value)
    }
  }

  const listId = id ? `${id}-listbox` : undefined
  const activeOptionId = listId && shown[highlight] ? `${listId}-opt-${highlight}` : undefined

  return <div className={`select ${open ? 'is-open' : ''}`} ref={box}>
    <button
      id={id}
      ref={trigger}
      type="button"
      className={`select-trigger ${className}`}
      aria-label={label}
      aria-haspopup={body ? 'dialog' : 'listbox'}
      aria-expanded={open}
      aria-controls={open ? listId : undefined}
      disabled={disabled}
      onClick={() => (open ? close() : expand())}
      onKeyDown={(event) => {
        if (open) {
          key(event)
          return
        }
        if (event.key === 'ArrowDown' || event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          expand()
        }
      }}
    >
      {leading ?? (icon && <Icon name={icon} size={15} />)}
      <span className="select-value">{triggerLabel ?? current?.label ?? value}</span>
      {current?.meta}
      {caret && <Icon className="select-caret" name="chevron" size={15} />}
    </button>
    {open && (body
      ? <div className="select-menu select-menu-panel" role="dialog" aria-label={label}>
        {body(close)}
        {foot}
      </div>
      : <div className="select-menu">
        {(filterExtra || choices.length >= searchFrom) && <div className="select-head">
          {choices.length >= searchFrom && <label className="select-search">
            <Icon name="search" size={14} />
            <input
              ref={search}
              aria-label={`Filter ${label.toLowerCase()}`}
              aria-controls={listId}
              aria-activedescendant={activeOptionId}
              placeholder="Filter"
              value={filter}
              onChange={(event) => { setFilter(event.target.value); setHighlight(0) }}
              onKeyDown={key}
            />
          </label>}
          {filterExtra}
        </div>}
        <div id={listId} ref={optionsRef} className="select-options" role="listbox" aria-label={label} onKeyDown={key}>
          {shown.length === 0
            ? <div className="select-note">{note ?? 'Nothing here.'}</div>
            : shown.map((choice, index) => <button
              key={choice.value}
              id={listId ? `${listId}-opt-${index}` : undefined}
              type="button"
              role="option"
              aria-selected={choice.value === value}
              aria-disabled={choice.disabled || undefined}
              disabled={choice.disabled}
              className={`select-option ${index === highlight ? 'active' : ''} ${choice.value === value ? 'chosen' : ''}`}
              onMouseEnter={() => { if (!choice.disabled) setHighlight(index) }}
              onClick={() => pick(choice.value)}
            >
              <span className="select-option-label">{choice.label}</span>
              {choice.meta}
              {choice.badge ? <span className="size-badge">{choice.badge}</span> : null}
              {choice.value === value ? <Icon name="check" size={14} /> : null}
            </button>)}
        </div>
        {foot}
      </div>)}
  </div>
}
