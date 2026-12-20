import { useEffect, useRef, useState } from 'react'
import type { ProjectView } from '../../../src/core/projects.js'
import { FolderPicker } from '../work/FolderInspector.js'
import { projectMark } from '../work/marks.js'
import { Icon } from '../ui/Icons.js'
import { message } from '../lib/format.js'

/** Optional Session context, selected directly or from remembered host folders. */
export function SessionFolder({ current, recent, disabled, onChoose, onInspect, onStart, onClose }: {
  current: ProjectView | null
  recent: ProjectView[]
  disabled: boolean
  onChoose(path: string | null): Promise<void>
  onInspect(id: string): void
  onStart(id: string): void
  onClose(): void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const pathInputRef = useRef<HTMLInputElement>(null)
  const [path, setPath] = useState(current?.path ?? '')
  const [browsing, setBrowsing] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    const origin = document.activeElement
    dialog.current?.showModal()
    if (!current) pathInputRef.current?.focus({ preventScroll: true })
    return () => { if (origin instanceof HTMLElement && origin.isConnected) origin.focus() }
  }, [current])
  async function choose(nextPath: string | null): Promise<void> {
    if (saving || disabled) return
    setSaving(true)
    setError(null)
    try { await onChoose(nextPath); onClose() }
    catch (err) { setError(message(err)) }
    finally { setSaving(false) }
  }
  // biome-ignore lint/a11y/useKeyWithClickEvents: Escape is handled via onCancel; backdrop click is a pointer convenience
  return <dialog
    className="session-folder-dialog"
    ref={dialog}
    aria-label="Session folder"
    onCancel={(event) => {
      event.preventDefault()
      if (browsing) {
        setBrowsing(false)
        return
      }
      if (!saving) onClose()
    }}
    onClick={(event) => {
      if (!browsing && !saving && event.target === dialog.current) onClose()
    }}
  >
    <header className="folder-picker-head"><h2 className="folder-picker-heading">Folder</h2><button className="icon-button" type="button" aria-label="Close" disabled={saving} onClick={onClose}><Icon name="x" size={16} /></button></header>
    {error && <p className="session-folder-error" role="alert">{error}</p>}
    {current && <section className="session-folder-current">
      <div className="session-folder-meta">
        <h3>{current.name}</h3>
        <p className={`session-folder-path ${current.error ? 'gone' : ''}`}>{current.error ?? current.path}</p>
      </div>
      <div className="save-actions">
        <button className="button" type="button" onClick={() => onInspect(current.id)}>Files, changes &amp; rules</button>
        <button className="button" type="button" disabled={saving || disabled} onClick={() => void choose(null)}>Clear folder</button>
        <button className="button primary" type="button" disabled={saving || !!current.error} onClick={() => onStart(current.id)}>New session here</button>
      </div>
    </section>}
    <form className="session-folder-form" onSubmit={(event) => { event.preventDefault(); void choose(path.trim()) }}>
      <label className="field"><span>Folder on the host</span><input ref={pathInputRef} value={path} placeholder="/path/to/folder" onChange={(event) => setPath(event.target.value)} /></label>
      <div className="save-actions">
        <button className="button" type="button" disabled={saving || disabled} onClick={() => setBrowsing(true)}>Browse…</button>
        <button className="button primary" type="submit" disabled={saving || disabled || !path.trim()}>{saving ? 'Changing folder…' : 'Use folder'}</button>
      </div>
    </form>
    {recent.length > 0 && <section className="session-folder-recent"><h3>Recent folders</h3><div className="session-folder-list">{recent.map((project) => <div className="entry-row" key={project.id}>
      <div className="session-folder-meta">
        <span className="session-folder-name"><Icon name={projectMark(project.icon)} size={14} /><span>{project.name}</span></span>
        <p className={`session-folder-path ${project.error ? 'gone' : ''}`}>{project.error ?? project.path}</p>
      </div>
      <div className="save-actions">
        <button className="button" type="button" disabled={saving || disabled || !!project.error} onClick={() => void choose(project.path)}>Use</button>
        <button className="icon-button" type="button" disabled={saving || !!project.error} title={`New session in ${project.name}`} aria-label={`New session in ${project.name}`} onClick={() => onStart(project.id)}><Icon name="plus" size={16} /></button>
      </div>
    </div>)}</div></section>}
    {disabled && <p className="session-folder-note">Folder changes are unavailable during a turn.</p>}
    {browsing && <FolderPicker onClose={() => setBrowsing(false)} onChoose={(path) => { setBrowsing(false); setPath(path); void choose(path) }} />}
  </dialog>
}
