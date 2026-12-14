import { EFFORT_LEVELS } from '@protocol'
import { EFFORT_LABELS } from '../lib/labels.js'

type Effort = (typeof EFFORT_LEVELS)[number]

/**
 * How hard the model thinks, as a segmented pill with one stop per level: the composer's
 * model panel and the settings screen ask the same question in the same shape, and the
 * choice applies on click.
 */
export function ReasoningSlider({ id, value, onChange }: {
  /** Wired to the field's own label where a `Field` wraps this. */
  id?: string
  value: Effort
  onChange(value: Effort): void
}) {
  return <div id={id} className="reasoning-slider" role="radiogroup" aria-label="Reasoning effort">
    {EFFORT_LEVELS.map((level) => {
      const active = level === value
      return <button
        key={level}
        type="button"
        role="radio"
        aria-checked={active}
        className={`reasoning-slider-option${active ? ' is-active' : ''}`}
        onClick={() => {
          if (!active) onChange(level)
        }}
      >
        {EFFORT_LABELS[level]}
      </button>
    })}
  </div>
}
