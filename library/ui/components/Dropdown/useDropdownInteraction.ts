import { useEffect, useRef, useState, type KeyboardEvent } from 'react'

type Option<T extends string> = { value: T; label: string; disabled?: boolean }

type Selection<T extends string> =
  | { multiple?: false; value: T | null; onChange: (value: T) => void }
  | { multiple: true; value: readonly T[]; onChange: (value: T[]) => void }

export function useDropdownInteraction<T extends string, Entry extends Option<T>>(
  options: readonly Entry[],
  selection: Selection<T>,
  { disabled, id, preserveSelectionOrder = false }: { disabled: boolean; id: string; preserveSelectionOrder?: boolean }
) {
  const { multiple, value, onChange } = selection
  const optionId = (index: number) => `${id}-option-${index}`
  const typed = useRef({ text: '', at: 0 })
  const [open, setOpen] = useState(false)
  const [active, setActive] = useState(-1)
  if (disabled && open) setOpen(false)

  const chosen: readonly T[] = multiple ? value : value === null ? [] : [value]
  const chosenOptions = options.filter((option) => chosen.includes(option.value))

  const enabled = (index: number) => options[index] !== undefined && !options[index].disabled
  const seek = (index: number, step: 1 | -1) => {
    for (let at = index; at >= 0 && at < options.length; at += step) if (enabled(at)) return at
    return -1
  }
  const show = (at?: number) => {
    const first = options.findIndex((option, index) => enabled(index) && (
      preserveSelectionOrder ? option.value === chosen[0] : chosen.includes(option.value)
    ))
    const fallback = preserveSelectionOrder && chosen.length > 0 ? -1 : seek(0, 1)
    setActive(at ?? (first >= 0 ? first : fallback))
    setOpen(true)
  }
  const close = () => {
    typed.current = { text: '', at: 0 }
    setOpen(false)
  }
  const choose = (index: number) => {
    const picked = options[index]?.value
    if (disabled || picked === undefined || !enabled(index)) return
    if (multiple) {
      if (preserveSelectionOrder) {
        onChange(chosen.includes(picked) ? chosen.filter((value) => value !== picked) : [...chosen, picked])
        return
      }
      const remaining = new Set(chosen)
      if (!remaining.delete(picked)) remaining.add(picked)
      const visible: T[] = []
      for (const option of options) {
        if (remaining.delete(option.value)) visible.push(option.value)
      }
      onChange([...visible, ...remaining])
    } else {
      if (picked !== value || preserveSelectionOrder) onChange(picked)
      close()
    }
  }

  useEffect(() => {
    if (open && active >= 0) document.getElementById(optionId(active))?.scrollIntoView?.({ block: 'nearest' })
  }, [open, active, id])

  const typeahead = (buffer: string) => {
    // One repeated letter steps through the options that start with it.
    const start = buffer.length === 1 && open ? active + 1 : 0
    const order = [...options.keys()].slice(start).concat([...options.keys()].slice(0, start))
    const match = order.find((index) => enabled(index) && options[index]?.label.toLowerCase().startsWith(buffer))
    return match
  }

  const keyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.ctrlKey || event.metaKey || event.nativeEvent.isComposing) return
    const { key } = event
    if (key === 'Shift') return
    if (event.altKey) {
      if (key === 'ArrowDown' || key === 'ArrowUp') {
        event.preventDefault()
        if (key === 'ArrowUp') close()
        else if (!open) show()
      }
      return
    }
    if (key === 'Tab') return close()
    const now = Date.now()
    const previous = now - typed.current.at <= 500 ? typed.current.text : ''
    if (key.length === 1 && (key !== ' ' || previous !== '')) {
      const letter = key.toLowerCase()
      const buffer = previous === letter ? letter : previous + letter
      typed.current = { text: buffer, at: now }
      event.preventDefault()
      const match = typeahead(buffer)
      if (match === undefined) return
      return open ? setActive(match) : show(match)
    }
    typed.current = { text: '', at: 0 }
    const moves: Record<string, () => void> = {
      ArrowDown: () => (open ? setActive((at) => (seek(at + 1, 1) >= 0 ? seek(at + 1, 1) : at)) : show()),
      ArrowUp: () => (open ? setActive((at) => (seek(at - 1, -1) >= 0 ? seek(at - 1, -1) : at)) : show()),
      Home: () => (open ? setActive(seek(0, 1)) : show(seek(0, 1))),
      End: () => (open ? setActive(seek(options.length - 1, -1)) : show(seek(options.length - 1, -1))),
      Enter: () => (open ? choose(active) : show()),
      ' ': () => (open ? choose(active) : show())
    }
    if (!Object.hasOwn(moves, key)) return
    // Enter and Space would also click the button, and the arrows would scroll the page.
    event.preventDefault()
    moves[key]?.()
  }


  return { active, setActive, chosen, chosenOptions, open, enabled, show, close, choose, keyDown, optionId }
}
