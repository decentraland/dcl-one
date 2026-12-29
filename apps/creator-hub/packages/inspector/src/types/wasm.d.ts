declare module '*.wasm' {
  const content: Uint8Array;
  export default content;
}
// The Blocks worker's build emits this one as a file (`build.js`).
declare module 'manifold-3d/manifold.wasm' {
  const url: string;
  export default url;
}
