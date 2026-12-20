import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { api } from '../lib/api.js'
import { useCopy } from '../lib/clipboard.js'
import { message } from '../lib/format.js'
import { languageOf } from '../../../src/core/highlight.ts'
import { humanSize } from '../../../src/util/format.ts'
import type { ProjectView } from '../../../src/core/projects.ts'
import { WaitLine } from '../ui/WaitLine.js'
import { Code } from '../ui/Code.js'
import { Field } from '../ui/Form.js'
import { Icon } from '../ui/Icons.js'
import { type Notice, useAutoDismiss } from '../ui/Notice.js'
import { PageHeader } from '../ui/PageHeader.js'
import { SkeletonList } from '../ui/Skeleton.js'
import { Panel } from '../ui/Workspace.js'

type FolderListing = {
  path: string
  name: string
  parent?: string
  folders: Array<{ name: string; path: string }>
  truncated: boolean
}
type WorkNode = {
  kind: 'folder' | 'file'
  name: string
  rel: string
  size?: number
  mtimeMs?: number
  children?: WorkNode[]
}
type WorkTree = {
  nodes: WorkNode[]
  files: number
  truncated: boolean
  warnings: string[]
}
type FilePage = {
  rel: string
  name: string
  size: number
  text: string
  from: number
  total: number
  next?: number
}
type DiffLine = { kind: 'add' | 'remove' | 'context'; text: string; old?: number; new?: number }
type DiffHunk = { header: string; lines: DiffLine[] }
type DiffFile = {
  path: string
  from?: string
  additions: number
  deletions: number
  hunks: DiffHunk[]
  note?: string
}
type WorkDiff =
  | { ok: true; source: 'git'; files: DiffFile[]; truncated: boolean; committed: boolean }
  | { ok: true; source: 'none'; reason: string }
type ProjectRules = {
  kind: 'present' | 'absent' | 'unreadable'
  file?: string
  error?: string
  prompt: string
}

type InspectorTab = 'files' | 'changes' | 'rules'

export function FolderPicker({ onChoose, onClose }: { onChoose(path: string): void; onClose(): void }) {
  const [listing, setListing] = useState<FolderListing | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const boxRef = useRef<HTMLDivElement>(null)
  const seq = useRef(0)

  const open = useCallback(async (path?: string): Promise<void> => {
    const mine = ++seq.current
    setBusy(true)
    try {
      const next = await api<FolderListing>('browse-folders', path ? { path } : {})
      if (mine !== seq.current) return
      setListing(next)
      setError(null)
    } catch (failure) {
      if (mine !== seq.current) return
      setError(message(failure))
    } finally {
      if (mine === seq.current) setBusy(false)
    }
  }, [])

  useEffect(() => { void open() }, [open])

  useEffect(() => {
    const origin = document.activeElement instanceof HTMLElement ? document.activeElement : null
    boxRef.current?.focus({ preventScroll: true })
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        onClose()
      }
    }
    document.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('keydown', onKeyDown, true)
      if (origin?.isConnected) origin.focus({ preventScroll: true })
    }
  }, [onClose])

  return <div className="folder-picker" role="dialog" aria-modal="true" aria-label="Choose a folder">
    <button className="folder-picker-scrim" type="button" aria-label="Close" tabIndex={-1} onClick={onClose} />
    <div className="folder-picker-inner" ref={boxRef} tabIndex={-1}>
      <header className="folder-picker-head">
        <div>
          <h2 className="folder-picker-heading">Choose a folder</h2>
          <p className="folder-picker-sub">On the machine Milo runs on.</p>
        </div>
        <button className="icon-button" type="button" aria-label="Close" onClick={onClose}><Icon name="x" size={16} /></button>
      </header>

      <div className="folder-picker-where">
        <button className="folder-picker-up" type="button" disabled={!listing?.parent || busy} onClick={() => listing?.parent && void open(listing.parent)}>
          <Icon name="arrow-left" size={15} /> Up
        </button>
        <span className="folder-picker-path" title={listing?.path}>{listing?.path ?? '…'}</span>
      </div>

      {error && (
        <div className="folder-picker-error" role="alert">
          <span>{error}</span>
          <button className="button" type="button" onClick={() => void open(listing?.path)}>Retry</button>
        </div>
      )}

      {listing === null
        ? <SkeletonList rows={5} label="Reading folders…" />
        : listing.folders.length === 0
          ? <p className="list-empty">No folders inside this one.</p>
          : <div className="folder-picker-list">
            {listing.folders.map((folder) => <button className="folder-picker-row" key={folder.path} type="button" onClick={() => void open(folder.path)}>
              <Icon name="folder" size={16} />
              <span className="folder-picker-name">{folder.name}</span>
              <Icon name="chevron" size={14} />
            </button>)}
          </div>}

      {listing?.truncated && <p className="folder-picker-note">Only the first folders are shown — there are more than fit here.</p>}

      <footer className="folder-picker-foot">
        <span className="folder-picker-name-line">{listing ? listing.name : ''}</span>
        <button className="button primary" type="button" disabled={!listing || busy} onClick={() => listing && onChoose(listing.path)}>
          Use this folder
        </button>
      </footer>
    </div>
  </div>
}

export function FolderInspector({ project, tick, onClose, onAskRules }: { project: ProjectView; tick: number; onClose(): void; onAskRules(prompt: string): void }) {
  const [notice, setNotice] = useState<Notice | null>(null)
  useAutoDismiss(notice, setNotice)
  const [tab, setTab] = useState<InspectorTab>('files')
  const [tree, setTree] = useState<WorkTree | null>(null)
  const [treeError, setTreeError] = useState<string | null>(null)
  const [treeQuery, setTreeQuery] = useState('')
  const [open, setOpen] = useState<WorkNode | null>(null)
  const [diff, setDiff] = useState<WorkDiff | null>(null)
  const [diffError, setDiffError] = useState<string | null>(null)
  const [rules, setRules] = useState<ProjectRules | null>(null)
  const [rulesError, setRulesError] = useState<string | null>(null)
  const [openDiffs, setOpenDiffs] = useState<ReadonlySet<string>>(() => new Set())
  const [tracking, setTracking] = useState(false)
  const [folderName, setFolderName] = useState<string | null>(null)
  const [folderBusy, setFolderBusy] = useState(false)
  const [folderError, setFolderError] = useState<string | null>(null)

  const treeSeq = useRef(0)
  const readTree = useCallback(async (): Promise<void> => {
    const mine = ++treeSeq.current
    try {
      const next = await api<WorkTree>('project-tree', { id: project.id })
      if (mine !== treeSeq.current) return
      setTree(next)
      setTreeError(null)
    } catch (error) {
      if (mine !== treeSeq.current) return
      setTreeError(message(error))
    }
  }, [project.id])

  const diffSeq = useRef(0)
  const readDiff = useCallback(async (): Promise<void> => {
    const mine = ++diffSeq.current
    try {
      const next = await api<WorkDiff>('project-diff', { id: project.id })
      if (mine !== diffSeq.current) return
      setDiff(next)
      setDiffError(null)
    } catch (error) {
      if (mine !== diffSeq.current) return
      setDiffError(message(error))
    }
  }, [project.id])

  const rulesSeq = useRef(0)
  const readRules = useCallback(async (): Promise<void> => {
    const mine = ++rulesSeq.current
    try {
      const next = await api<ProjectRules>('project-rules', { id: project.id })
      if (mine !== rulesSeq.current) return
      setRules(next)
      setRulesError(null)
    } catch (error) {
      if (mine !== rulesSeq.current) return
      setRulesError(message(error))
    }
  }, [project.id])

  useEffect(() => { void readTree(); void readDiff(); void readRules() }, [readTree, readDiff, readRules])
  useEffect(() => { if (tick > 0) { void readTree(); void readDiff(); void readRules() } }, [tick, readTree, readDiff, readRules])

  const track = useCallback(async (): Promise<void> => {
    setTracking(true)
    try {
      const next = await api<WorkDiff>('project-track', { id: project.id })
      setDiff(next)
      setDiffError(null)
      setTreeError(null)
    } catch (error) {
      setDiffError(message(error))
    } finally {
      setTracking(false)
    }
  }, [project.id])

  const createFolder = useCallback(async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    const name = folderName?.trim() ?? ''
    if (!name) return
    setFolderBusy(true)
    setFolderError(null)
    try {
      const next = await api<WorkTree>('project-folder', { id: project.id, name })
      setTree(next)
      setFolderName(null)
    } catch (error) {
      setFolderError(message(error))
    } finally {
      setFolderBusy(false)
    }
  }, [folderName, project.id])

  const filteredNodes = useMemo(() => {
    if (!tree) return []
    const q = treeQuery.trim().toLowerCase()
    if (!q) return tree.nodes
    return filterTree(tree.nodes, q)
  }, [tree, treeQuery])

  const changedCount = diff?.source === 'git' && diff.committed ? diff.files.length : 0

  function toggleDiff(filePath: string): void {
    setOpenDiffs((current) => {
      const next = new Set(current)
      if (next.has(filePath)) next.delete(filePath)
      else next.add(filePath)
      return next
    })
  }

  function expandAllDiffs(): void {
    if (diff?.source !== 'git') return
    if (openDiffs.size === diff.files.length) setOpenDiffs(new Set())
    else setOpenDiffs(new Set(diff.files.map((f) => f.path)))
  }

  function openRulesFile(): void {
    const file = rules?.file ?? 'AGENTS.md'
    setTab('files')
    setOpen({ kind: 'file', name: file.split('/').pop() ?? file, rel: file })
  }

  return <Panel
    notice={notice}
    onDismiss={() => setNotice(null)}
    head={<PageHeader
      back={<button className="settings-back" type="button" onClick={onClose}><Icon name="arrow-left" /><span>Session</span></button>}
      title={project.name}
      description={project.error ?? project.path}
      action={project.error === undefined ? (
        <div className="work-tabs" role="tablist" aria-label="Folder sections">
          <button type="button" role="tab" aria-selected={tab === 'files'} className={`work-tab ${tab === 'files' ? 'active' : ''}`} onClick={() => setTab('files')}>
            <span>Files</span>
            {tree && <span className="work-tab-count">{tree.files}</span>}
          </button>
          <button type="button" role="tab" aria-selected={tab === 'changes'} className={`work-tab ${tab === 'changes' ? 'active' : ''}`} onClick={() => setTab('changes')}>
            <span>Changes</span>
            {changedCount > 0 && <span className="work-tab-count">{changedCount}</span>}
          </button>
          <button type="button" role="tab" aria-selected={tab === 'rules'} className={`work-tab ${tab === 'rules' ? 'active' : ''}`} onClick={() => setTab('rules')}>
            <span>Rules</span>
          </button>
        </div>
      ) : undefined}
    />}
  >
    {project.error === undefined && tab === 'rules' && <section className="work-changes" role="tabpanel" aria-label="Rules">
      <header className="work-files-head">
        <h2 className="work-files-title">Folder rules</h2>
      </header>

      {rulesError
        ? <div className="panel-state"><p role="alert">Could not read this folder’s rules: {rulesError}</p><button className="button" type="button" onClick={() => void readRules()}>Try again</button></div>
        : rules === null
          ? <SkeletonList rows={1} label="Reading this folder’s rules…" />
          : rules.kind === 'present'
            ? <div className="work-changes-none">
              <p className="list-empty">This folder’s rules are in <code>{rules.file ?? 'AGENTS.md'}</code>. A Session started here follows them.</p>
              <div className="work-rules-actions">
                <button className="button primary" type="button" onClick={openRulesFile}>
                  <Icon name="file" size={14} /> Open {rules.file ?? 'AGENTS.md'}
                </button>
                <button className="button" type="button" onClick={() => onAskRules(rules.prompt)}>
                  <Icon name="edit" size={14} /> Review rules with Milo
                </button>
              </div>
            </div>
            : rules.kind === 'unreadable'
              ? <p className="list-empty" role="alert">This folder has an <code>{rules.file ?? 'AGENTS.md'}</code> that could not be read: {rules.error}</p>
              : <div className="work-changes-none">
                <p className="list-empty">This folder has no <code>AGENTS.md</code> — the file that tells a Session started here how the project is worked in: its commands, its layout, and its conventions.</p>
                <button className="button primary" type="button" onClick={() => onAskRules(rules.prompt)}>
                  <Icon name="edit" size={14} /> Write the rules
                </button>
              </div>}
    </section>}

    {project.error === undefined && tab === 'changes' && <section className="work-changes" role="tabpanel" aria-label="Changes">
      <header className="work-files-head">
        <h2 className="work-files-title">Changes</h2>
        <div className="work-files-side">
          {changedCount > 0 && <button className="button" type="button" onClick={expandAllDiffs}>
            {openDiffs.size === changedCount ? 'Collapse all' : 'Expand all'}
          </button>}
          <button className="icon-button" type="button" aria-label="Refresh changes" title="Refresh changes" onClick={() => void readDiff()}>
            <Icon name="refresh" size={15} />
          </button>
        </div>
      </header>

      {diffError
        ? <div className="panel-state"><p role="alert">Could not read the changes: {diffError}</p><button className="button" type="button" onClick={() => void readDiff()}>Try again</button></div>
        : diff === null
          ? <SkeletonList rows={2} label="Reading the changes…" />
          : diff.source === 'none' || !diff.committed
            ? <div className="work-changes-none">
              <p className="list-empty">
                {diff.source === 'none'
                  ? `${diff.reason} Milo reads a folder’s changes through git, so there is nothing here to compare this one to.`
                  : 'Nothing is recorded in this repository yet, so every file in it counts as new.'}
              </p>
              <span className="work-changes-note">Git keeps the history locally, in a <code>.git</code> folder inside the project. Nothing is sent anywhere.</span>
              <button className="button primary" type="button" disabled={tracking} onClick={() => void track()}>
                <Icon name="branch" size={14} /> {tracking ? 'Recording…' : diff.source === 'none' ? 'Start a repository' : 'Record the first state'}
              </button>
            </div>
            : diff.files.length === 0
              ? <p className="list-empty">Working tree is clean — no changes.</p>
              : <div className="work-diff-list">
                {diff.files.map((file) => <DiffFileRow
                  key={file.path}
                  file={file}
                  open={openDiffs.has(file.path)}
                  onToggle={() => toggleDiff(file.path)}
                />)}
              </div>}

      {diff?.source === 'git' && diff.committed && diff.truncated && <p className="work-files-note">Only the first {diff.files.length} changed files are shown — there are more than fit here.</p>}
    </section>}

    {project.error === undefined && tab === 'files' && <section className="work-files" role="tabpanel" aria-label="Files">
      <header className="work-files-head">
        <label className="work-tree-search">
          <Icon name="search" size={14} />
          <input
            aria-label="Filter files"
            placeholder="Filter files…"
            value={treeQuery}
            onChange={(event) => setTreeQuery(event.target.value)}
          />
          {treeQuery && <button type="button" className="icon-button" aria-label="Clear filter" onClick={() => setTreeQuery('')}><Icon name="x" size={13} /></button>}
        </label>
        <div className="work-files-side">
          {tree && <span className="work-files-count">{tree.files} {tree.files === 1 ? 'file' : 'files'}</span>}
          <button
            className="icon-button"
            type="button"
            aria-label="Refresh files"
            title="Refresh files"
            onClick={() => void readTree()}
          ><Icon name="refresh" size={15} /></button>
          <button
            className="icon-button"
            type="button"
            aria-label="New folder"
            title="New folder"
            disabled={folderBusy || tree === null}
            onClick={() => { setFolderError(null); setFolderName('') }}
          ><Icon name="folder-plus" size={16} /></button>
        </div>
      </header>

      {folderName !== null && <form className="work-rename" onSubmit={(event) => void createFolder(event)}>
        <Field label="Folder name"><input value={folderName} onChange={(event) => setFolderName(event.target.value)} maxLength={80} /></Field>
        <div className="save-actions">
          <button className="button" type="button" onClick={() => { setFolderName(null); setFolderError(null) }}>Cancel</button>
          <button className="button primary" type="submit" disabled={folderBusy || !folderName.trim()}>{folderBusy ? 'Creating…' : 'Create folder'}</button>
        </div>
      </form>}
      {folderError && <p className="work-file-error" role="alert">{folderError}</p>}

      <div className={`work-files-split ${open ? 'has-file' : ''}`}>
        <div className="work-tree-pane">
          {treeError
            ? <div className="panel-state"><p role="alert">Could not read this folder: {treeError}</p><button className="button" type="button" onClick={() => void readTree()}>Try again</button></div>
            : tree === null
              ? <SkeletonList rows={4} label="Reading this folder…" />
              : filteredNodes.length === 0
                ? <p className="list-empty">{treeQuery ? 'No files match that filter.' : 'This folder is empty.'}</p>
                : <div className="work-tree">
                  {filteredNodes.map((node) => <TreeNode key={node.rel} node={node} openRel={open?.rel ?? null} forceOpen={Boolean(treeQuery.trim())} onOpen={setOpen} />)}
                </div>}
        </div>
        {open && <FileView project={project.id} node={open} onClose={() => setOpen(null)} />}
      </div>

      {tree?.truncated && <p className="work-files-note">Only the first {tree.files} files are shown — the folder holds more than fits here.</p>}
      {tree && tree.warnings.length > 0 && <p className="work-files-note">{tree.warnings.join(' · ')}</p>}
    </section>}
  </Panel>
}

function filterTree(nodes: WorkNode[], query: string): WorkNode[] {
  const result: WorkNode[] = []
  for (const node of nodes) {
    if (node.kind === 'file') {
      if (node.rel.toLowerCase().includes(query) || node.name.toLowerCase().includes(query)) result.push(node)
    } else {
      const children = filterTree(node.children ?? [], query)
      if (children.length > 0 || node.name.toLowerCase().includes(query)) {
        result.push({ ...node, children })
      }
    }
  }
  return result
}

function Path({ value }: { value: string }) {
  const cut = value.lastIndexOf('/')
  return <>
    {cut !== -1 && <span className="path-dir">{value.slice(0, cut + 1)}</span>}
    <span className="path-name">{value.slice(cut + 1)}</span>
  </>
}

function DiffFileRow({ file, open, onToggle }: { file: DiffFile; open: boolean; onToggle(): void }) {
  const moved = file.from === undefined ? '' : ` (was ${file.from})`
  const language = languageOf(file.path)
  return <div className="work-diff-file">
    <button className="work-diff-row" type="button" aria-expanded={open} onClick={onToggle}>
      <Icon className="work-tree-twist" name="chevron" size={13} />
      <span className="work-diff-path" title={file.path}><Path value={file.path} />{moved}</span>
      {(file.additions > 0 || file.deletions > 0) && <span className="work-diff-count">
        {file.additions > 0 && <span className="plus">+{file.additions}</span>}
        {file.deletions > 0 && <span className="minus">−{file.deletions}</span>}
      </span>}
    </button>
    {open && <div className="work-diff-hunks">
      {file.hunks.map((hunk) => <div className="work-diff-hunk" key={hunk.header}>
        <div className="work-diff-hunk-head">@@ {hunk.header} @@</div>
        {hunk.lines.map((line) => <div className={`work-diff-line ${line.kind}`} key={`${line.kind}:${line.old ?? ''}:${line.new ?? ''}`}>
          <span className="work-diff-num">{line.old ?? ''}</span>
          <span className="work-diff-num">{line.new ?? ''}</span>
          <span className="work-diff-mark">{line.kind === 'add' ? '+' : line.kind === 'remove' ? '−' : ' '}</span>
          <span className="work-diff-text">{line.text === '' ? ' ' : <Code code={line.text} language={language} />}</span>
        </div>)}
      </div>)}
      {file.note && <p className="work-diff-note">{file.note}</p>}
    </div>}
  </div>
}

function TreeNode({ node, openRel, forceOpen, onOpen }: {
  node: WorkNode
  openRel: string | null
  forceOpen?: boolean
  onOpen(node: WorkNode): void
}) {
  const [folded, setFolded] = useState(true)
  const expanded = forceOpen || !folded

  if (node.kind === 'folder') {
    const children = node.children ?? []
    return <div className="work-tree-branch">
      <button className="work-tree-row folder" type="button" aria-expanded={expanded} onClick={() => setFolded((current) => !current)}>
        <Icon className="work-tree-twist" name="chevron" size={13} />
        <Icon className="work-tree-mark" name="folder" size={15} />
        <span className="work-tree-name">{node.name}</span>
        <span className="work-tree-count">{children.length}</span>
      </button>
      {expanded && <div className="work-tree-children">
        {children.map((child) => <TreeNode key={child.rel} node={child} openRel={openRel} forceOpen={forceOpen} onOpen={onOpen} />)}
      </div>}
    </div>
  }

  return <button className={`work-tree-row file ${openRel === node.rel ? 'open' : ''}`} type="button" aria-current={openRel === node.rel ? 'true' : undefined} onClick={() => onOpen(node)}>
    <span className="work-tree-twist" />
    <Icon className="work-tree-mark" name="file" size={15} />
    <span className="work-tree-name">{node.name}</span>
    <span className="work-tree-size">{humanSize(node.size ?? 0)}</span>
  </button>
}

function FileView({ project, node, onClose }: { project: string; node: WorkNode; onClose(): void }) {
  const [pages, setPages] = useState<FilePage[]>([])
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [wrap, setWrap] = useState(false)
  const seq = useRef(0)

  const read = useCallback(async (offset?: number): Promise<void> => {
    const mine = ++seq.current
    setBusy(true)
    try {
      const next = await api<FilePage>('project-file', { id: project, path: node.rel, ...(offset !== undefined ? { offset } : {}) })
      if (mine !== seq.current) return
      setPages((current) => (offset === undefined ? [next] : [...current, next]))
      setError(null)
    } catch (failure) {
      if (mine !== seq.current) return
      setError(message(failure))
    } finally {
      if (mine === seq.current) setBusy(false)
    }
  }, [project, node.rel])

  useEffect(() => { setPages([]); setError(null); void read() }, [read])

  const first = pages[0]
  const last = pages[pages.length - 1]
  const combined = useMemo(() => pages.map((page) => page.text).join('\n'), [pages])
  const lines = useMemo(() => (combined === '' ? [] : combined.split('\n')), [combined])
  const { state: pathCopy, copy: copyPath } = useCopy(node.rel)
  const { state: bodyCopy, copy: copyBody } = useCopy(combined)

  return <section className="work-file">
    <header className="work-file-head">
      <span className="work-file-name" title={node.rel}><Path value={node.rel} /></span>
      <span className="work-file-meta">{first === undefined ? '' : first.total === 0 ? 'Empty' : `${first.total} lines · ${humanSize(first.size)}`}</span>
      <button className="icon-button" type="button" title={pathCopy === 'copied' ? 'Path copied' : 'Copy path'} aria-label="Copy path" onClick={copyPath}><Icon name={pathCopy === 'copied' ? 'check' : 'link'} size={14} /></button>
      {combined && <button className="icon-button" type="button" title={bodyCopy === 'copied' ? 'Copied' : 'Copy file'} aria-label="Copy file contents" onClick={copyBody}><Icon name={bodyCopy === 'copied' ? 'check' : 'copy'} size={14} /></button>}
      <button className={`icon-button ${wrap ? 'active' : ''}`} type="button" title="Toggle word wrap" aria-pressed={wrap} aria-label="Toggle word wrap" onClick={() => setWrap((w) => !w)}><Icon name="code" size={14} /></button>
      <button className="icon-button" type="button" aria-label="Close the file" onClick={onClose}><Icon name="x" size={16} /></button>
    </header>
    {error
      ? <p className="work-file-error" role="alert">{error}</p>
      : first === undefined
        ? <WaitLine label="Reading the file…" />
        : first.total === 0
          ? <p className="list-empty">This file is empty.</p>
          : <>
            <div className={`work-file-code-wrap${wrap ? ' is-wrap' : ''}`}>
              <div className="work-file-gutter" aria-hidden="true">
                {Array.from({ length: lines.length }, (_, i) => first.from + i).map((lineNumber) => <span key={lineNumber}>{lineNumber}</span>)}
              </div>
              <pre className="work-file-code"><Code code={combined} language={node.rel} /></pre>
            </div>
            <div className="work-file-foot">
              <span className="work-file-where">Showing lines {first.from}–{first.from + Math.max(0, lines.length - 1)} of {first.total}</span>
              {last?.next !== undefined && <button className="button" type="button" disabled={busy} onClick={() => void read(last.next)}>Load more</button>}
            </div>
          </>}
  </section>
}
