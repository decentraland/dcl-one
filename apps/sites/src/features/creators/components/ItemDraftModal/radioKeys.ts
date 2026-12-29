import type { KeyboardEvent } from 'react'

const STEPS: Record<string, number> = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }

/** Arrow keys, Home and End for a radio group: picks the option and focuses its radio, in document order. */
export function pickRadioWithKeys<V>(
  event: KeyboardEvent<HTMLElement>,
  options: readonly V[],
  value: V,
  onChange: (value: V) => void
) {
  const step = STEPS[event.key]
  let next: number
  if (event.key === 'Home') next = 0
  else if (event.key === 'End') next = options.length - 1
  else if (step !== undefined) next = (options.indexOf(value) + step + options.length) % options.length
  else return
  event.preventDefault()
  onChange(options[next])
  event.currentTarget.querySelectorAll<HTMLElement>('[role="radio"]')[next]?.focus()
}
