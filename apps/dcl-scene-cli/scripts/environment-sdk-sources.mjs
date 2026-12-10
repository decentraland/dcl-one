// What refresh-environment-sdk.mjs takes from each generated SDK source. The archive records the sha256 of that
// part and check-environment-sdk.mjs compares the same part, so the three files that list every component
// (index.gen.ts, global.gen.ts, component-names.gen.ts) count only for the three components the archive binds.
export const names = ['Skybox', 'Sun', 'EnvironmentFog']

// The generator writes each component as one `/** @public */ export const <Name>: ...` that starts
// a line, its further lines indented. The declaration is copied as text, not reimplemented.
function declaration(text, name) {
  const lines = text.split('\n')
  const start = lines.findIndex(line => line.startsWith(`/** @public */ export const ${name}:`))
  if (start < 0) throw new Error(`generated component is missing: ${name}`)
  let end = start + 1
  while (end < lines.length && /^\s/.test(lines[end])) end++
  return lines.slice(start, end).join('\n').trim().slice('/** @public */ '.length)
}

/** The number component-names.gen.ts gives the component. */
export function componentId(text, name) {
  const match = text.match(new RegExp('"core::' + name + '": (\\d+)'))
  if (!match) throw new Error(`generated ID is missing: ${name}`)
  return Number(match[1])
}

/** The part of the generated source `relative` (under packages/@dcl/ecs/src) that the refresh reads. */
export function used(relative, text) {
  if (relative === 'components/generated/index.gen.ts' || relative === 'components/generated/global.gen.ts') {
    return names.map(name => declaration(text, name)).join('\n')
  }
  if (relative === 'components/generated/component-names.gen.ts') {
    return names.map(name => `core::${name}: ${componentId(text, name)}`).join('\n')
  }
  return text
}
