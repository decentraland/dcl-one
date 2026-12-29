/** The value of the lowercase header `name` in a `Headers`, or in the plain object a `Headers` becomes once
 *  serialized (the engine's fetch answer). */
export function headerValue(headers: unknown, name: string): unknown {
  if (headers != null && typeof (headers as { get?: unknown }).get === 'function') {
    return (headers as { get(name: string): unknown }).get(name)
  }
  if (headers != null && typeof headers === 'object') {
    return Object.entries(headers).find(([key]) => key.toLowerCase() === name)?.[1]
  }
  return undefined
}
