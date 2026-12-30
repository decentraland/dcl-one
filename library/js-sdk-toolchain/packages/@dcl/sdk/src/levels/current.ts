import type { Loader } from './loader'

let current: Loader | undefined

export function setLoader(loader: Loader) {
  current = loader
}

export function getLoader(): Loader {
  if (!current) {
    throw new Error('This scene has no levels to load. Make one in the Creator Hub, and use levels from main() on.')
  }
  return current
}
