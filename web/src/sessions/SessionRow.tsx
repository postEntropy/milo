import { useCallback, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { formatWhen } from '../../../src/core/time.js'
import { Icon } from '../ui/Icons.js'
import { useFloatingMenu } from '../ui/useFloatingMenu.js'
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
 */
export function SessionMark({ running, unread }: { running?: boolean; unread?: boolean }) {
  if (running) return <span className="session-running" role="img" aria-label="Running" />
  if (unread) return <span className="session-unread" role="img" aria-label="Unread" />
  return null
}

/**
 * A session row in the sidebar or drawer. Its actions menu renders in a portal so
 * rows near the bottom of the scrolling list are never clipped.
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
  const cancelledRef = useRef(false)

  const closeMenu = useCallback((): void => setMenuOpen(false), [])
  const { triggerRef, menuRef, style, onMenuKeyDown } = useFloatingMenu({
    open: menuOpen,
    onClose: closeMenu,
    placement: 'bottom-end',
    offset: 4,
  })

  const meta = projectName ? `${sessionMeta(session)} · ${projectName}` : sessionMeta(session)

  const handleSaveRename = async () => {
    if (cancelledRef.current) {
      cancelledRef.current = false
      return
    }
    setEditing(false)
    const next = editTitle.trim()
    if (next !== (session.title ?? '')) {
      await onRename(session.id, next)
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
            aria-label="Rename session"
            // biome-ignore lint/a11y/noAutofocus: intentional focus for inline rename
            autoFocus
            value={editTitle}
            onChange={(e) => setEditTitle(e.target.value)}
            onBlur={() => void handleSaveRename()}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.preventDefault()
                cancelledRef.current = true
                setEditing(false)
                setEditTitle(session.title ?? '')
              }
            }}
          />
        </form>
      ) : (
        <button className="session-row" type="button" aria-current={active ? 'page' : undefined} onClick={onClick}>
          {session.bot && <BotAvatar avatar={botAvatarOf(session.bot)} size={30} />}
          <span className="session-content">
            <span className="session-title-row">
              <span className="session-title" title={session.label}>{session.label}</span>
              {session.bot && <span className="session-bot-badge">{session.bot.name}</span>}
              {session.surface === 'spotlight' && <span className="session-surface">Spotlight</span>}
            </span>
            <span className="session-preview-row">
              <span className="session-preview" title={meta}>{meta}</span>
            </span>
          </span>
        </button>
      )}

      <SessionMark running={session.running} unread={session.unread} />

      <div className="session-row-actions">
        <button
          ref={triggerRef}
          className={`session-more-btn ${menuOpen ? 'open' : ''}`}
          type="button"
          title="Session actions"
          aria-label={`Actions for ${session.label}`}
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          onClick={(e) => {
            e.stopPropagation()
            setMenuOpen((prev) => !prev)
          }}
        >
          <Icon name="dots" size={16} />
        </button>

        {menuOpen && createPortal(
          <div
            ref={menuRef}
            className="session-dropdown session-dropdown-portal"
            role="menu"
            aria-label={`Actions for ${session.label}`}
            style={style ?? { position: 'fixed', visibility: 'hidden' }}
            onKeyDown={onMenuKeyDown}
          >
            <button
              className="session-dropdown-item"
              type="button"
              role="menuitem"
              onClick={(e) => {
                e.stopPropagation()
                setMenuOpen(false)
                cancelledRef.current = false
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
          </div>,
          document.body,
        )}
      </div>
    </div>
  )
}
