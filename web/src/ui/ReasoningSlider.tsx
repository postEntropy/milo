import { useId } from 'react'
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
  const name = useId()
  return <div id={id} className="reasoning-slider" role="radiogroup" aria-label="Reasoning effort">
    {EFFORT_LEVELS.map((level) => {
      const active = level === value
      return <label key={level} className={`reasoning-slider-option${active ? ' is-active' : ''}`}>
        <input
          className="sr-only"
          type="radio"
          name={name}
          value={level}
          checked={active}
          onChange={() => onChange(level)}
        />
        {EFFORT_LABELS[level]}
      </label>
    })}
  </div>
}
