// Whether this HUD runs the in-world Shop: it does unless the url asks for the old catalogue page (`?shop=old`). Read once,
// before the engine's url sync rewrites it.
export const IN_WORLD_SHOP = new URLSearchParams(location.search).get('shop') !== 'old'
