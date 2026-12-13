import { useEffect, useState } from 'react'
import { api } from '../lib/api.js'
import { message } from '../lib/format.js'
import { skillOriginLabel } from '../lib/labels.js'
import { formatWhen } from '../../../src/core/time.js'
import { Markdown } from '../chat/Markdown.js'
import { Icon } from '../ui/Icons.js'
import { PageHeader } from '../ui/PageHeader.js'
import { Panel } from '../ui/Workspace.js'

export interface SkillDrawerTarget {
  name: string
  description?: string
  repo?: string
  source?: string
  installs?: string
  origin?: string
  installedAt?: string
  installed: boolean
}

interface SkillDetail {
  name: string
  description: string
  body: string
  origin?: string
  installedAt?: string
}

export function SkillDrawer({
  skill,
  busy,
  onClose,
  onInstall,
  onRemove,
}: {
  skill: SkillDrawerTarget
  busy: boolean
  onClose: () => void
  onInstall: (source: string, name?: string) => Promise<void>
  onRemove: (name: string) => Promise<void>
}) {
  const [detail, setDetail] = useState<SkillDetail | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  useEffect(() => {
    let active = true
    setDetail(null)
    setLoading(true)
    setError(null)
    const body = skill.installed
      ? { name: skill.name }
      : { name: skill.name, source: skill.source ?? skill.repo }
    api<SkillDetail>('skill-detail', body)
      .then((result) => {
        if (!active) return
        setDetail(result)
      })
      .catch((err) => {
        if (!active) return
        setError(message(err))
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => { active = false }
  }, [skill.installed, skill.name, skill.repo, skill.source])

  const origin = detail?.origin ?? skill.origin ?? skill.source ?? skill.repo
  const description = detail?.description ?? skill.description
  const installedAt = detail?.installedAt ?? skill.installedAt
  const meta: string[] = []
  if (skill.repo) meta.push(skill.repo)
  else if (skill.installed) meta.push(skillOriginLabel(origin))
  if (skill.installs) meta.push(`${skill.installs} install${skill.installs === '1' ? '' : 's'}`)
  if (installedAt) {
    const ms = Date.parse(installedAt)
    if (Number.isFinite(ms)) meta.push(`Installed ${formatWhen(ms)}`)
  }

  const installSource = skill.source ?? (skill.repo ? `${skill.repo}/${skill.name}` : '')

  return (
    <div className="routine-drawer-layer" role="dialog" aria-modal="true" aria-label={skill.name}>
      <button className="routine-drawer-scrim" type="button" aria-label={`Close ${skill.name}`} onClick={onClose} />
      <div className="routine-drawer">
        <Panel
          head={
            <PageHeader
              back={
                <button className="settings-back" type="button" onClick={onClose}>
                  <Icon name="x" />
                  <span>Close</span>
                </button>
              }
              title={skill.name}
              description={meta.join(' · ') || undefined}
              action={
                skill.installed ? (
                  <button
                    className="button danger settings-btn-sm"
                    type="button"
                    disabled={busy}
                    onClick={() => void onRemove(skill.name)}
                  >
                    Remove
                  </button>
                ) : installSource ? (
                  <button
                    className="button primary settings-btn-sm"
                    type="button"
                    disabled={busy}
                    onClick={() => void onInstall(skill.source ?? skill.repo ?? installSource, skill.name)}
                  >
                    <Icon name="download" size={14} /> Install
                  </button>
                ) : null
              }
            />
          }
        >
          <div className="skill-drawer-content">
            {description && <p className="skill-drawer-summary">{description}</p>}
            {origin && (
              <div className="skill-drawer-origin">
                <span className="skill-drawer-origin-label">Source</span>
                {/^https?:\/\//i.test(origin) ? (
                  <a className="skill-drawer-origin-link" href={origin} target="_blank" rel="noreferrer">
                    {origin}
                  </a>
                ) : (
                  <code className="skill-drawer-origin-code">{origin}</code>
                )}
              </div>
            )}
            <div className="skill-drawer-section">
              <div className="skill-drawer-section-title">Instructions</div>
              {loading ? (
                <p className="settings-empty-inline">Loading instructions…</p>
              ) : error ? (
                <p className="skill-drawer-error" role="alert">{error}</p>
              ) : detail?.body ? (
                <div className="panel-doc skill-drawer-doc">
                  <Markdown text={detail.body} />
                </div>
              ) : (
                <p className="settings-empty-inline">No instructions found.</p>
              )}
            </div>
          </div>
        </Panel>
      </div>
    </div>
  )
}
