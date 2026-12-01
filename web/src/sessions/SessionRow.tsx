import { useEffect, useRef, useState } from 'react'
import { formatWhen } from '../../../src/core/time.js'
import { Icon } from '../ui/Icons.js'
import { BotAvatar, botAvatarOf } from '../crew/BotAvatar.js'
import type { SessionSummary } from './types.js'

/** What a row says under the name: how much has been said, and when. */
export function sessionMeta(session: SessionSummary): string {
  const count = `${session.messageCount} ${session.messageCount === 1 ? 'message' : 'messages'}`
  return session.messageCount > 0 ? `${count} · ${formatWhen(session.updatedAt)}` : formatWhen(session.updatedAt)
}

/**
 * The mark a session's row wears, read off the session's own state: one dot, never
 * two. Running outranks unread — it is the newer news — so a session that is both
 * drawing a turn and holding something unread reads as running until the turn ends.
 * The pulse is the whole difference: it says something is happening now, while the
 * still dot says something is waiting to be read.
 */
export function SessionMark({ running, unread }: { running?: boolean; unread?: boolean }) {
  if (running) return <span className="session-running" role="img" aria-label="Running" />
  if (unread) return <span className="session-unread" role="img" aria-label="Unread" />
  return null
}

/**
 * A session row, wherever a list draws one in the drawer. One declaration, so the
 * name, the second line, the running dot and the actions under the dots cannot drift.
 */
export function SessionRow({
  session,
  projectName,
  active,
  onClick,
  onRename,
  onTraces,
  onExport,
  onCopy,
  onDelete,
}: {
  session: SessionSummary
  projectName?: string
  active: boolean
  onClick(): void
  onRename(id: string, title: string): Promise<void>
  onTraces(id: string): void
  onExport(id: string): Promise<void>
  onCopy(id: string): void
  onDelete(id: string): Promise<void>
}) {
  const [editing, setEditing] = useState(false)
  const [editTitle, setEditTitle] = useState(session.title ?? '')
  const [menuOpen, setMenuOpen] = useState(false)
  const menuRef = useRef<HTMLDivElement>(null)
  const moreBtnRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    if (!menuOpen) return
    const items = (): HTMLButtonElement[] =>
      Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? [])
    items()[0]?.focus()
    const onDocClick = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false)
      }
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        setMenuOpen(false)
        moreBtnRef.current?.focus()
        return
      }
      if (!menuRef.current?.contains(document.activeElement)) return
      const list = items()
      if (list.length === 0) return
      const index = list.indexOf(document.activeElement as HTMLButtonElement)
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        list[(index + 1) % list.length]?.focus()
      } else if (e.key === 'ArrowUp') {
        e.preventDefault()
        list[(index - 1 + list.length) % list.length]?.focus()
      } else if (e.key === 'Home') {
        e.preventDefault()
        list[0]?.focus()
      } else if (e.key === 'End') {
        e.preventDefault()
        list[list.length - 1]?.focus()
      }
    }
    window.addEventListener('click', onDocClick)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('click', onDocClick)
      window.removeEventListener('keydown', onKey)
    }
  }, [menuOpen])

  const handleSaveRename = async () => {
    setEditing(false)
    if (editTitle.trim() !== (session.title ?? '')) {
      await onRename(session.id, editTitle.trim())
    }
  }

  return (
    <div className={`session-item ${active ? 'active' : ''} ${menuOpen ? 'menu-open' : ''}`}>
      {editing ? (
        <form
          className="session-rename-form"
          onSubmit={(e) => {
            e.preventDefault()
            void handleSaveRename()
          }}
        >
          <input
            className="session-rename-input"
            // biome-ignore lint/a11y/noAutofocus: intentional focus for inline rename
            autoFocus
            value={editTitle}
            onChange={(e) => setEditTitle(e.target.value)}
            onBlur={() => void handleSaveRename()}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                setEditing(false)
                setEditTitle(session.title ?? '')
              }
            }}
          />
        </form>
      ) : (
        <button className="session-row" type="button" aria-current={active ? 'page' : undefined} aria-label={session.label} onClick={onClick}>
          {session.bot && <BotAvatar avatar={botAvatarOf(session.bot)} size={30} />}
          <span className="session-content">
            <span className="session-title-row">
              <span className="session-title">{session.label}</span>
              {session.bot && <span className="session-bot-badge">{session.bot.name}</span>}
              {session.surface === 'spotlight' && <span className="session-surface">Spotlight</span>}
            </span>
            <span className="session-preview-row">
              <span className="session-preview">{projectName ? `${sessionMeta(session)} · ${projectName}` : sessionMeta(session)}</span>
            </span>
          </span>
        </button>
      )}

      <SessionMark running={session.running} unread={session.unread} />

      <div className="session-row-actions" ref={menuRef}>
        <button
          ref={moreBtnRef}
          className={`session-more-btn ${menuOpen ? 'open' : ''}`}
          type="button"
          title="Session actions"
          aria-label="Session actions"
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          onClick={(e) => {
            e.stopPropagation()
            setMenuOpen((prev) => !prev)
          }}
        >
          <Icon name="dots" size={16} />
        </button>

        {menuOpen && (
          <div className="session-dropdown" role="menu">
            <button
              className="session-dropdown-item"
              type="button"
              role="menuitem"
              onClick={(e) => {
                e.stopPropagation()
                setMenuOpen(false)
                setEditTitle(session.title || session.preview || '')
                setEditing(true)
              }}
            >
              <Icon name="edit" size={16} />
              <span>Rename</span>
            </button>
            <button
              className="session-dropdown-item"
              type="button"
              role="menuitem"
              onClick={(e) => {
                e.stopPropagation()
                setMenuOpen(false)
                void onExport(session.id)
              }}
            >
              <Icon name="download" size={16} />
              <span>Export</span>
            </button>
            <button
              className="session-dropdown-item"
              type="button"
              role="menuitem"
              onClick={(e) => {
                e.stopPropagation()
                setMenuOpen(false)
                onTraces(session.id)
              }}
            >
              <Icon name="chart" size={16} />
              <span>Traces</span>
            </button>
            <button
              className="session-dropdown-item"
              type="button"
              role="menuitem"
              onClick={(e) => {
                e.stopPropagation()
                setMenuOpen(false)
                onCopy(session.id)
              }}
            >
              <Icon name="copy" size={16} />
              <span>Copy ID</span>
            </button>
            <button
              className="session-dropdown-item danger"
              type="button"
              role="menuitem"
              onClick={(e) => {
                e.stopPropagation()
                setMenuOpen(false)
                void onDelete(session.id)
              }}
            >
              <Icon name="trash" size={16} />
              <span>Delete</span>
            </button>
          </div>
        )}
      </div>
    </div>
  )
}
