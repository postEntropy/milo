import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { ModelInfo } from '../../../src/core/providers/models.js'
import { Icon } from './Icons.js'
import { ModelDetails, modelDisplayName } from './ModelDetails.js'
import { ProviderMark } from './ProviderMark.js'

type Preset = { id: string; name: string }

/**
 * Choosing which model answers, on a screen wide enough for two columns: the
 * providers on the left, the models of the one being looked at on the right.
 * Clicking a provider only shows its list — the choice is the model, which fixes
 * the pair at once — so nothing that is set moves while the person browses, and
 * what is set stays marked wherever the eye goes.
 *
 * The settings screen and the composer's model pill both draw it. The caller
 * names the container, so the same panes are a section there and a menu here.
 */
export function ModelPicker({ presets, provider, model, browsing, catalog, onBrowse, onPick, className = 'model-picker', note, compact = false }: {
  presets: Preset[]
  /** What is set, marked whether or not it is the one being shown. */
  provider: string
  model: string
  /** The provider being looked at, whose catalog is the list on the right. */
  browsing: string
  /** Null until the looked-at provider's catalog has been read. */
  catalog: ModelInfo[] | null
  onBrowse(provider: string): void
  onPick(model: string): void
  /** The container's own class: the settings screen names it, the composer names it. */
  className?: string
  /** Why the list is empty, where the caller knows: the composer says what failed. */
  note?: ReactNode
  /** Compact popover treatment (composer): drop section headings and focus the filter. */
  compact?: boolean
}) {
  const [filter, setFilter] = useState('')
  const searchRef = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (compact) searchRef.current?.focus()
  }, [compact])
  const trimmedFilter = filter.trim()
  const query = trimmedFilter.toLowerCase()
  const orderedPresets = [...presets].sort((a, b) => (a.id === provider ? -1 : b.id === provider ? 1 : 0))
  const shown = (catalog ?? [])
    .filter((item) => {
      if (!query) return true
      const displayName = modelDisplayName(item)
      return `${item.id} ${item.name ?? ''} ${displayName}`.toLowerCase().includes(query)
    })
    .sort((a, b) => {
      const aChosen = browsing === provider && a.id === model
      const bChosen = browsing === provider && b.id === model
      return aChosen ? -1 : bChosen ? 1 : 0
    })
  const canUseManual = catalog !== null && trimmedFilter.length > 0 && !catalog.some((item) => item.id === trimmedFilter)

  return <div className={className}>
    <div className="model-picker-pane">
      {!compact && <h3>Providers</h3>}
      <div className="model-picker-list">
        {orderedPresets.length === 0 ? <p className="model-picker-note">No provider with a key is configured yet. Add one in Settings.</p>
          : orderedPresets.map((preset) => <button
          key={preset.id}
          type="button"
          className={`model-picker-row ${preset.id === browsing ? 'browsing' : ''} ${preset.id === provider ? 'chosen' : ''}`}
          aria-current={preset.id === provider ? 'true' : undefined}
          onClick={() => onBrowse(preset.id)}
        >
          <ProviderMark id={preset.id} size={15} />
          <span className="model-picker-name">{preset.name}</span>
          {preset.id === provider && <Icon name="check" size={14} />}
        </button>)}
      </div>
    </div>
    <div className="model-picker-pane">
      {!compact && <h3>Models</h3>}
      <label className="model-picker-search">
        <Icon name="search" size={14} />
        <input ref={searchRef} aria-label="Filter models" placeholder="Search models…" value={filter} onChange={(event) => setFilter(event.target.value)} />
        {filter && <button type="button" className="icon-button" aria-label="Clear filter" onClick={() => setFilter('')}>
          <Icon name="x" size={14} />
        </button>}
      </label>
      <div className="model-picker-list">
        {canUseManual && (
          <button
            type="button"
            className={`model-picker-row${trimmedFilter === model && browsing === provider ? ' chosen' : ''}`}
            onClick={() => onPick(trimmedFilter)}
          >
            <Icon name="plus" size={14} />
            <span className="model-picker-name">Use “{trimmedFilter}”</span>
          </button>
        )}
        {catalog === null ? <p className="model-picker-note">Reading this provider’s models…</p>
          : shown.length === 0 && !canUseManual ? <p className="model-picker-note">{catalog.length === 0 ? note ?? 'This provider reports no models. Type a model ID above to use it.' : 'No model matches that.'}</p>
            : shown.map((item) => {
              const isChosen = item.id === model && browsing === provider
              const displayName = modelDisplayName(item)
              return <button
                key={item.id}
                type="button"
                className={`model-picker-row ${isChosen ? 'chosen' : ''}`}
                aria-current={isChosen ? 'true' : undefined}
                onClick={() => onPick(item.id)}
              >
                <span className="model-picker-text">
                  <span className="model-picker-name">{displayName}</span>
                  {displayName !== item.id && <span className="model-picker-id">{item.id}</span>}
                </span>
                <ModelDetails model={item} />
                {isChosen && <Icon name="check" size={14} />}
              </button>
            })}
      </div>
    </div>
  </div>
}
