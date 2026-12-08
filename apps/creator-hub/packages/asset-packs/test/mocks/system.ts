// No-op stubs for the `~system/*` modules actions.ts imports at eval time, so the module graph loads.

const noop = async () => ({});

export const movePlayerTo = noop;
export const triggerEmote = noop;
export const triggerSceneEmote = noop;
export const openExternalUrl = noop;
export const teleportTo = noop;
export const changeRealm = noop;
export const signedFetch = noop;
export const send = noop;
export const getRealm = noop;
export const getExplorerInformation = noop;
export const subscribe = noop;
export const isServer = async () => ({ isServer: false });
