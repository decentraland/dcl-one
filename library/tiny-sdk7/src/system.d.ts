// What the scene runtime gives a scene that the runtime of this package uses: the `~system`
// modules it calls and `console`. A scene that calls more of them can add @dcl/js-runtime's
// declarations.
declare module '~system/EngineApi' {
  export function crdtSendToRenderer(body: { data: Uint8Array }): Promise<{ data: Uint8Array[] }>
}

declare const console: {
  log(...data: unknown[]): void
  error(...data: unknown[]): void
}
