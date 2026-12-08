// The bundler's module for a package that imports `ws`: wallets use it only as a fallback, and every supported runtime has a WebSocket global.
const PlatformWebSocket = globalThis.WebSocket;

export { PlatformWebSocket as WebSocket };
export default PlatformWebSocket;
