// Rust's function names, made short enough to read: `<a::B<C> as d::E>::run::{closure#0}` is
// `a::B::run`.

/** Where the bracket that opens at `at` closes; an arrow of a function's type closes none. */
function closing(text: string, at: number): number {
  let depth = 0
  for (let index = at; index < text.length; index++) {
    if (text[index] === '<') depth++
    else if (text[index] === '>' && text[index - 1] !== '-' && --depth === 0) return index
  }
  return text.length
}

/** Where ` as ` splits the inside of a `<type as trait>`. */
function asAt(text: string): number {
  for (let index = 0; index < text.length; index++) {
    if (text[index] === '<') index = closing(text, index)
    else if (text.startsWith(' as ', index)) return index
  }
  return -1
}

export function plainName(name: string): string {
  let text = name.replace(/\[[0-9a-f]{8,16}\]/g, '').replace(/(?<!^wasm-function)\[\d+\]$/, '')
  if (text.startsWith('<')) {
    const end = closing(text, 0)
    const inside = text.slice(1, end)
    const at = asAt(inside)
    const type = plainName((at < 0 ? inside : inside.slice(0, at)).replace(/^(?:&|\*const |\*mut |mut |dyn )+/, ''))
    // calling a function through a trait is calling the function
    if (at >= 0 && /^ as core::ops::function::Fn/.test(inside.slice(at))) return type
    text = type + text.slice(end + 1)
  }
  let out = ''
  for (let index = 0; index < text.length; index++) {
    if (text[index] === '<') index = closing(text, index)
    else out += text[index]
  }
  return out.replace(/::(?=::|$)/g, '').replace(/::\{(?:closure|shim)[^}]*\}/g, '').replace(/::(?=::|$)/g, '')
}

/** `plainName`, with the types a generic function was made for by their last names: `a::run<b::C<D>>`
 *  is `a::run<C>`. */
export function nameWithTypes(name: string): string {
  const plain = plainName(name)
  const text = name.replace(/\[[0-9a-f]{8,16}\]/g, '')
  let at = text.startsWith('<') ? closing(text, 0) + 1 : 0
  while (at < text.length && !(text[at] === '<' && closing(text, at) === text.length - 1)) at = text[at] === '<' ? closing(text, at) + 1 : at + 1
  if (at >= text.length) return plain
  const types: string[] = []
  let from = at + 1
  for (let index = from; index < text.length; index++) {
    if (text[index] === '<' && index > at) index = closing(text, index)
    if (text[index] !== ',' && index !== text.length - 1) continue
    types.push(plainName(text.slice(from, index).trim()).split('::').at(-1)!)
    from = index + 1
  }
  return `${plain}<${types.join(', ')}>`
}

/** For a line of text: `a::b::C::run` is `a: C::run`, and `a::b::run` is `a: run`. */
export function shortName(plain: string): string {
  const crate = crateOf(plain)
  if (!crate) return plain
  const parts = plain.split('::')
  return `${crate}: ${parts.slice(/^[A-Z]/.test(parts.at(-2)!) ? -2 : -1).join('::')}`
}

export const crateOf = (plain: string): string | undefined => /^([a-z_][a-z0-9_]*)::/.exec(plain)?.[1]
