const noop = () => {};

export const MAIN_WINDOW_ID = 'main';
export const getWindow = () => undefined;
export const isRealmDown = () => false;
export const gatewayProject = () => null;
export const explorerTools = () => [];
export const onExplorerToolsChanged = () => noop;
export const callExplorerTool = noop;
export const launchPreview = noop;
export const previewStatus = noop;
export const stopExplorerGateway = noop;
export const stopPreview = noop;

export const app = { getPath: () => '', getVersion: () => '0.0.0', isPackaged: false };

const log = { info: noop, warn: noop, error: noop, debug: noop };
export default log;
