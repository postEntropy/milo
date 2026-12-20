import { useEffect, useRef, useState } from 'react'
import type { ModelInfo } from '../../../src/core/providers/models.js'
import { Icon } from '../ui/Icons.js'
import { ModelDetails, modelDisplayName } from '../ui/ModelDetails.js'
import { ProviderMark } from '../ui/ProviderMark.js'

type Preset = { id: string; name: string; models: string[] }

/**
 * Mobile model picker sheet: a full-height overlay with provider chips,
 * search input, and a scrollable model list with detail badges.
 */
export function MobileModelSheet({
  presets,
  provider,
  model,
  browsing,
  catalog,
  onBrowse,
  onPick,
  onClose,
}: {
  presets: Preset[]
  provider: string
  model: string
  browsing: string
  catalog: ModelInfo[] | null
  onBrowse(provider: string): void
  onPick(model: string): void
  onClose(): void
}) {
  const [filter, setFilter] = useState('')
  const sheetRef = useRef<HTMLDivElement>(null)
  const backRef = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    const previous = document.activeElement
    backRef.current?.focus()
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        onClose()
        return
      }
      if (event.key === 'Tab' && sheetRef.current) {
        const focusable = Array.from(
          sheetRef.current.querySelectorAll<HTMLElement>(
            'button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])',
          ),
        )
        if (focusable.length === 0) return
        const first = focusable[0]
        const last = focusable[focusable.length - 1]
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault()
          last.focus()
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault()
          first.focus()
        }
      }
    }
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('keydown', onKey)
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus()
    }
  }, [onClose])
  const orderedPresets = [...presets].sort((a, b) => (a.id === provider ? -1 : b.id === provider ? 1 : 0))
  const trimmedFilter = filter.trim()
  const query = trimmedFilter.toLowerCase()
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

  return (
    <div ref={sheetRef} className="mobile-model-sheet" role="dialog" aria-modal="true" aria-label="Select model">
      <header className="mobile-model-sheet-head">
        <button
          ref={backRef}
          className="settings-strip-back"
          type="button"
          aria-label="Close"
          title="Close"
          onClick={onClose}
        >
          <Icon name="arrow-left" size={17} />
        </button>
        <h2>Select model</h2>
      </header>

      <div
        className="mobile-model-chips"
        role="tablist"
        aria-label="Providers"
        onKeyDown={(event) => {
          if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return
          const index = orderedPresets.findIndex((p) => p.id === browsing)
          if (index < 0) return
          event.preventDefault()
          const next = orderedPresets[(index + (event.key === 'ArrowRight' ? 1 : -1) + orderedPresets.length) % orderedPresets.length]
          if (next) onBrowse(next.id)
        }}
      >
        {orderedPresets.map((preset) => (
          <button
            key={preset.id}
            type="button"
            role="tab"
            aria-selected={preset.id === browsing}
            className={`mobile-model-chip ${preset.id === browsing ? 'active' : ''}`}
            onClick={() => onBrowse(preset.id)}
          >
            <ProviderMark id={preset.id} size={14} />
            {preset.name}
            {preset.id === provider && <Icon name="check" size={12} />}
          </button>
        ))}
      </div>

      <div className="mobile-model-search-wrap">
        <label className="model-picker-search">
          <Icon name="search" size={14} />
          <input
            aria-label="Filter models"
            placeholder="Filter models"
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
          />
          {filter && (
            <button
              type="button"
              className="icon-button"
              aria-label="Clear filter"
              onClick={() => setFilter('')}
            >
              <Icon name="x" size={14} />
            </button>
          )}
        </label>
      </div>

      <div className="mobile-model-list">
        {canUseManual && (
          <button
            type="button"
            className={`mobile-model-item${trimmedFilter === model && browsing === provider ? ' chosen' : ''}`}
            onClick={() => {
              onPick(trimmedFilter)
              onClose()
            }}
          >
            <div className="mobile-model-item-main">
              <span className="mobile-model-item-id">Use “{trimmedFilter}”</span>
            </div>
            <Icon name="plus" size={16} />
          </button>
        )}
        {catalog === null ? (
          <p className="model-picker-note">Reading this provider’s models…</p>
        ) : shown.length === 0 && !canUseManual ? (
          <p className="model-picker-note">
            {catalog.length === 0
              ? 'This provider reports no models. Type a model ID above to use it.'
              : 'No model matches that.'}
          </p>
        ) : (
          shown.map((item) => {
            const isChosen = item.id === model && browsing === provider
            const displayName = modelDisplayName(item)
            return (
              <button
                key={item.id}
                type="button"
                className={`mobile-model-item ${isChosen ? 'chosen' : ''}`}
                aria-current={isChosen ? 'true' : undefined}
                onClick={() => {
                  onPick(item.id)
                  onClose()
                }}
              >
                <div className="mobile-model-item-main">
                  <span className="mobile-model-item-id">{displayName}</span>
                  {displayName !== item.id && <span className="model-picker-id">{item.id}</span>}
                  <ModelDetails model={item} />
                </div>
                {isChosen && <Icon name="check" size={16} />}
              </button>
            )
          })
        )}
      </div>
    </div>
  )
}
