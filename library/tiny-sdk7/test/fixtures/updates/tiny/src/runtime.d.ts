declare module '~system/Runtime' {
  export function getWorldTime(body: {}): Promise<{ seconds: number }>
}
