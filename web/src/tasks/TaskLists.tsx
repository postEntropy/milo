import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { api } from '../lib/api.js'
import { message } from '../lib/format.js'
import { formatWhen } from '../../../src/core/time.js'
import { usePhone } from '../lib/phone.js'
import { Field } from '../ui/Form.js'
import { confirm } from '../ui/Confirm.js'
import { Icon, type IconName } from '../ui/Icons.js'
import { Notice, useAutoDismiss } from '../ui/Notice.js'
import { PageHeader } from '../ui/PageHeader.js'
import { SkeletonList } from '../ui/Skeleton.js'
import { Panel, SplitWorkspace } from '../ui/Workspace.js'

type TaskItem = { id: string; content: string; completed: boolean; createdAt: number }
type TaskList = { id: string; name: string; createdAt: number; items: TaskItem[] }

/** Starter list names offered on the empty state for one-click creation. */
const TASK_LIST_STARTERS: ReadonlyArray<{ icon: IconName; title: string; detail: string }> = [
  { icon: 'spark', title: 'Today', detail: 'Create a list for today’s priorities' },
  { icon: 'folder', title: 'Project backlog', detail: 'Create a list for upcoming project work' },
  { icon: 'light', title: 'Reading & ideas', detail: 'Create a list for links, notes and ideas' },
]

/**
 * Shared task lists synced with Milo across Sessions.
 * Uses per-item pending state so checking off one task never freezes the whole list.
 */
export function TaskLists({
  tick,
  selectedId: controlledSelectedId,
  onSelect,
}: {
  tick: number
  selectedId?: string | null
  onSelect?: (id: string | null) => void
}) {
  const [lists, setLists] = useState<TaskList[] | null>(null)
  const listsRef = useRef<TaskList[] | null>(null)
  listsRef.current = lists
  const [localSelectedId, setLocalSelectedId] = useState<string | null>(null)
  const selectedId = controlledSelectedId !== undefined ? controlledSelectedId : localSelectedId
  const selectedIdRef = useRef(selectedId)
  selectedIdRef.current = selectedId
  const setSelectedId = useCallback(
    (next: string | null | ((current: string | null) => string | null)) => {
      const resolved = typeof next === 'function' ? next(selectedIdRef.current) : next
      if (onSelect) onSelect(resolved)
      else setLocalSelectedId(resolved)
    },
    [onSelect],
  )
  const [notice, setNotice] = useState<Notice | null>(null)
  useAutoDismiss(notice, setNotice)
  const [pendingKey, setPendingKey] = useState<string | null>(null)
  const [pendingItems, setPendingItems] = useState<ReadonlySet<string>>(() => new Set())
  const [loadError, setLoadError] = useState<string | null>(null)
  const phone = usePhone()

  const loadSeq = useRef(0)
  const refresh = useCallback(async (): Promise<void> => {
    const mine = ++loadSeq.current
    try {
      const next = await api<TaskList[]>('task-lists')
      if (mine !== loadSeq.current) return
      setLists(next)
      setSelectedId((current) => (current && next.some((list) => list.id === current) ? current : null))
      setLoadError(null)
    } catch (error) {
      if (mine !== loadSeq.current) return
      setLoadError(message(error))
    }
  }, [setSelectedId])

  useEffect(() => { void refresh() }, [refresh])
  // biome-ignore lint/correctness/useExhaustiveDependencies: tick is a change signal only
  useEffect(() => { void refresh() }, [tick, refresh])

  const act = useCallback(async (
    body: Record<string, unknown>,
    options: { quiet?: boolean; itemId?: string } = {},
  ): Promise<boolean> => {
    const itemId = options.itemId
    if (itemId) {
      setPendingItems((current) => new Set(current).add(itemId))
    } else {
      setPendingKey(String(body.action ?? 'busy'))
    }
    setNotice((current) => (current?.error ? null : current))
    try {
      const previous = listsRef.current ?? []
      const result = await api<{ result: string; lists: TaskList[] }>('task-list-action', body)
      setLists(result.lists)
      if (body.action === 'create') {
        const known = new Set(previous.map((list) => list.id))
        const created = result.lists.find((list) => !known.has(list.id))
        if (created) setSelectedId(created.id)
      } else {
        setSelectedId((current) => (current && result.lists.some((list) => list.id === current) ? current : null))
      }
      if (!options.quiet) setNotice({ text: result.result, error: false })
      return true
    } catch (error) {
      setNotice({ text: message(error), error: true })
      return false
    } finally {
      if (itemId) {
        setPendingItems((current) => {
          const next = new Set(current)
          next.delete(itemId)
          return next
        })
      } else {
        setPendingKey(null)
      }
    }
  }, [setSelectedId])

  const selected = lists?.find((list) => list.id === selectedId) ?? null
  const openCount = useMemo(
    () => lists?.reduce((sum, list) => sum + list.items.filter((item) => !item.completed).length, 0) ?? 0,
    [lists],
  )
  const savingList = pendingKey !== null

  if (phone || lists === null || lists.length === 0) {
    if (selected) return <TaskListDetail
      key={selected.id}
      list={selected}
      notice={notice}
      saving={savingList}
      pendingItems={pendingItems}
      onDismiss={() => setNotice(null)}
      onBack={() => setSelectedId(null)}
      onAct={act}
    />
    return <TaskListIndex
      lists={lists}
      openCount={openCount}
      notice={notice}
      loadError={loadError}
      saving={savingList}
      onDismiss={() => setNotice(null)}
      onSelect={setSelectedId}
      onCreate={(name) => act({ action: 'create', name }, { quiet: true })}
      onRetry={() => { setLoadError(null); void refresh() }}
    />
  }

  const activeList = selected ?? lists[0]!

  const rail = <>
    <header className="workspace-rail-head">
      <div>
        <h2 className="workspace-rail-title">Task lists</h2>
        <p className="workspace-rail-desc">Shared across Sessions</p>
      </div>
      <div className="panel-count"><strong>{openCount}</strong><span>open</span></div>
    </header>
    <div className="tasklist-list">
      {lists.map((list) => <TaskListRow
        key={list.id}
        list={list}
        active={list.id === activeList.id}
        onClick={() => setSelectedId(list.id)}
      />)}
    </div>
    <div className="tasklist-footer">
      <TaskListCreate saving={savingList} onCreate={(name) => act({ action: 'create', name }, { quiet: true })} />
    </div>
  </>

  return <SplitWorkspace label="Task lists" rail={rail}>
    <Notice notice={notice} onDismiss={() => setNotice(null)} />
    <TaskListDetail
      key={activeList.id}
      list={activeList}
      notice={notice}
      saving={savingList}
      pendingItems={pendingItems}
      onDismiss={() => setNotice(null)}
      onBack={() => setSelectedId(null)}
      onAct={act}
      inSplit
    />
  </SplitWorkspace>
}

function TaskListIndex({
  lists,
  openCount,
  notice,
  loadError,
  saving,
  onDismiss,
  onSelect,
  onCreate,
  onRetry,
}: {
  lists: TaskList[] | null
  openCount: number
  notice: Notice | null
  loadError: string | null
  saving: boolean
  onDismiss(): void
  onSelect(id: string): void
  onCreate(name: string): Promise<boolean>
  onRetry(): void
}) {
  return <Panel
    notice={notice}
    onDismiss={onDismiss}
    head={<PageHeader
      title="Task lists"
      description="Keep the things you and Milo are working on, together across Sessions."
      action={lists && lists.length > 0 ? <div className="panel-count"><strong>{openCount}</strong><span>open</span></div> : undefined}
    />}
  >
    {lists === null
      ? loadError
        ? <div className="panel-state"><p role="alert">Could not read your task lists: {loadError}</p><button className="button" type="button" onClick={onRetry}>Try again</button></div>
        : <SkeletonList rows={3} label="Reading your task lists…" />
      : lists.length === 0
        ? <div className="panel-empty">
          <span className="panel-empty-mark"><Icon name="list-check" size={22} /></span>
          <h3>No task lists yet</h3>
          <p className="panel-empty-copy">Create a list for a project, an idea, or anything else you want Milo to keep track of with you.</p>
          <TaskListCreate saving={saving} onCreate={onCreate} />
          <div className="suggestion-grid empty-starters">
            {TASK_LIST_STARTERS.map((starter) => <button
              key={starter.title}
              type="button"
              className="suggestion"
              title={starter.detail}
              disabled={saving}
              onClick={() => void onCreate(starter.title)}
            >
              <Icon name={starter.icon} size={16} />
              <span>{starter.title}</span>
            </button>)}
          </div>
        </div>
        : <div className="tasklist-list">
          {lists.map((list) => <TaskListRow key={list.id} list={list} onClick={() => onSelect(list.id)} />)}
        </div>}
    {lists && lists.length > 0 && <div className="tasklist-footer">
      <TaskListCreate saving={saving} onCreate={onCreate} />
    </div>}
  </Panel>
}

function TaskListRow({ list, active, onClick }: { list: TaskList; active?: boolean; onClick(): void }) {
  const total = list.items.length
  const open = list.items.filter((item) => !item.completed).length
  const done = total - open
  const ratio = total === 0 ? 0 : Math.round((done / total) * 100)
  const activity = list.items.reduce((latest, item) => Math.max(latest, item.createdAt), list.createdAt)
  return <button className={`tasklist-card${active ? ' active' : ''}`} type="button" aria-current={active ? 'true' : undefined} onClick={onClick}>
    <span className="tasklist-card-main">
      <span className="tasklist-card-name">{list.name}</span>
      <span className="tasklist-card-meta">{total === 0 ? 'No tasks yet' : `${total} ${total === 1 ? 'task' : 'tasks'} · ${formatWhen(activity)}`}</span>
      {total > 0 && <span className="tasklist-mini-track" aria-hidden="true"><span className="tasklist-mini-fill" style={{ width: `${ratio}%` }} /></span>}
    </span>
    <span className="tasklist-card-count"><span className="tasklist-open">{open}</span><span>open</span></span>
    <Icon className="tasklist-card-chevron" name="chevron" size={16} />
  </button>
}

function TaskListCreate({ saving, onCreate }: { saving: boolean; onCreate(name: string): Promise<boolean> }) {
  const [name, setName] = useState('')
  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()
    const trimmed = name.trim()
    if (!trimmed) return
    const ok = await onCreate(trimmed)
    if (ok) setName('')
  }
  return <form className="tasklist-new" onSubmit={(event) => void submit(event)}>
    <input className="tasklist-input" aria-label="New list name" placeholder="New list name" value={name} onChange={(event) => setName(event.target.value)} maxLength={80} />
    <button className="button primary" type="submit" disabled={saving || !name.trim()}><Icon name="plus" size={15} /><span>Create</span></button>
  </form>
}

function TaskListDetail({
  list,
  notice,
  saving,
  pendingItems,
  onDismiss,
  onBack,
  onAct,
  inSplit,
}: {
  list: TaskList
  notice: Notice | null
  saving: boolean
  pendingItems: ReadonlySet<string>
  onDismiss(): void
  onBack(): void
  onAct(body: Record<string, unknown>, options?: { quiet?: boolean; itemId?: string }): Promise<boolean>
  inSplit?: boolean
}) {
  const [newTask, setNewTask] = useState('')
  const [renaming, setRenaming] = useState(false)
  const [rename, setRename] = useState(list.name)
  const [clearingCompleted, setClearingCompleted] = useState(false)
  const renameRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (renaming) renameRef.current?.focus()
  }, [renaming])

  const todo = list.items.filter((item) => !item.completed)
  const completed = list.items.filter((item) => item.completed)
  const total = list.items.length
  const pct = total === 0 ? 0 : Math.round((completed.length / total) * 100)

  function addTask(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault()
    const content = newTask.trim()
    if (!content) return
    void onAct({ action: 'add', name: list.name, item: content }, { quiet: true }).then((ok) => { if (ok) setNewTask('') })
  }

  function saveRename(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault()
    const next = rename.trim()
    if (!next || next === list.name) { setRenaming(false); return }
    void onAct({ action: 'rename', name: list.name, newName: next }).then((ok) => { if (ok) setRenaming(false) })
  }

  async function removeList(): Promise<void> {
    if (await confirm({
      title: 'Delete task list?',
      message: `Delete “${list.name}” and its tasks?`,
      confirmLabel: 'Delete',
      tone: 'danger',
    })) void onAct({ action: 'delete', name: list.name })
  }

  async function clearCompleted(): Promise<void> {
    if (completed.length === 0) return
    if (!(await confirm({
      title: 'Clear completed tasks?',
      message: `Remove ${completed.length} completed ${completed.length === 1 ? 'task' : 'tasks'} from “${list.name}”?`,
      confirmLabel: 'Clear',
      tone: 'danger',
    }))) return
    setClearingCompleted(true)
    try {
      for (const item of completed) {
        const ok = await onAct({ action: 'remove', name: list.name, itemId: item.id }, { quiet: true, itemId: item.id })
        if (!ok) break
      }
    } finally {
      setClearingCompleted(false)
    }
  }

  return <Panel
    inSplit={inSplit}
    notice={notice}
    onDismiss={onDismiss}
    head={<PageHeader
      back={!inSplit ? <button className="settings-back" type="button" onClick={onBack}><Icon name="arrow-left" /><span>Task lists</span></button> : undefined}
      title={list.name}
      description={total === 0 ? 'No tasks yet' : `${todo.length} open · ${completed.length} completed (${pct}%)`}
      action={<div className="tasklist-actions">
        <button className="button" type="button" onClick={() => { setRename(list.name); setRenaming(true) }}><Icon name="edit" size={14} /> Rename</button>
        <button className="button danger" type="button" disabled={saving} onClick={removeList}><Icon name="trash" size={14} /> Delete</button>
      </div>}
    />}
  >
    {total > 0 && (
      <div className="tasklist-progress" role="progressbar" aria-label="List progress" aria-valuemin={0} aria-valuemax={total} aria-valuenow={completed.length}>
        <span className="tasklist-progress-fill" style={{ width: `${pct}%` }} />
      </div>
    )}
    {renaming && <form
      className="tasklist-rename"
      onSubmit={saveRename}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault()
          setRenaming(false)
        }
      }}
    >
      <Field label="List name"><input ref={renameRef} value={rename} onChange={(event) => setRename(event.target.value)} maxLength={80} /></Field>
      <div className="save-actions">
        <button className="button" type="button" onClick={() => setRenaming(false)}>Cancel</button>
        <button className="button primary" type="submit" disabled={saving || !rename.trim()}>Save name</button>
      </div>
    </form>}
    <form className="tasklist-add" onSubmit={addTask}>
      <input className="tasklist-input" aria-label="Add a task" placeholder="Add something to this list…" value={newTask} onChange={(event) => setNewTask(event.target.value)} maxLength={300} />
      <button className="button primary" type="submit" disabled={saving || !newTask.trim()}><Icon name="plus" size={15} /> Add task</button>
    </form>
    {total === 0
      ? <div className="routine-runs-empty"><Icon name="list-check" size={18} /><span>This list is ready when you are. Add a task above, or ask Milo to remember one for you.</span></div>
      : <div className="tasklist-groups">
        {todo.length > 0 && <section className="tasklist-group">
          <div className="tasklist-group-head">
            <h3 className="section-label">To do <span>{todo.length}</span></h3>
          </div>
          {todo.map((item) => <TaskRow
            key={item.id}
            item={item}
            busy={pendingItems.has(item.id) || clearingCompleted}
            onToggle={() => void onAct({ action: 'complete', name: list.name, itemId: item.id }, { quiet: true, itemId: item.id })}
            onRemove={() => void onAct({ action: 'remove', name: list.name, itemId: item.id }, { quiet: true, itemId: item.id })}
          />)}
        </section>}
        {completed.length > 0 && <section className="tasklist-group">
          <div className="tasklist-group-head">
            <h3 className="section-label">Completed <span>{completed.length}</span></h3>
            <button className="tasklist-clear-btn" type="button" disabled={clearingCompleted} onClick={() => void clearCompleted()}>
              {clearingCompleted ? 'Clearing…' : 'Clear completed'}
            </button>
          </div>
          {completed.map((item) => <TaskRow
            key={item.id}
            item={item}
            busy={pendingItems.has(item.id) || clearingCompleted}
            onToggle={() => void onAct({ action: 'reopen', name: list.name, itemId: item.id }, { quiet: true, itemId: item.id })}
            onRemove={() => void onAct({ action: 'remove', name: list.name, itemId: item.id }, { quiet: true, itemId: item.id })}
          />)}
        </section>}
      </div>}
  </Panel>
}

function TaskRow({ item, busy, onToggle, onRemove }: { item: TaskItem; busy: boolean; onToggle(): void; onRemove(): void }) {
  return <div className={`tasklist-row ${item.completed ? 'completed' : ''} ${busy ? 'is-pending' : ''}`}>
    <button
      className="tasklist-check"
      type="button"
      aria-pressed={item.completed}
      disabled={busy}
      aria-label={item.completed ? `Reopen ${item.content}` : `Complete ${item.content}`}
      onClick={onToggle}
    >
      {item.completed && <Icon name="check" size={12} />}
    </button>
    <span className="tasklist-row-text">{item.content}</span>
    <button
      className="icon-button tasklist-row-remove"
      type="button"
      title="Remove task"
      aria-label={`Remove ${item.content}`}
      disabled={busy}
      onClick={onRemove}
    >
      <Icon name="trash" size={14} />
    </button>
  </div>
}
