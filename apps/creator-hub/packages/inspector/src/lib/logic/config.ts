import { version } from '@dcl/asset-packs/package.json';

export type InspectorConfig = {
  dataLayerRpcWsUrl: string | null;
  dataLayerRpcParentUrl: string | null;
  binIndexJsUrl: string | null;
  disableSmartItems: boolean;
  contentUrl: string;
  segmentAppId: string | null;
  segmentUserId: string | null;
  segmentKey: string | null;
  projectId: string | null;
  catalystBaseUrl: string | null;
  /** Marketplace catalog contract (`GET /v1/catalog`), searched by the AvatarShape panel for wearables and emotes. */
  marketplaceApiUrl: string;
  /** Realm the Bevy renderer loads its scene from: an HTTP URL of a running content server. */
  bevyRealm: string | null;
  bevyPosition: string | null;
  /** Realm URL of the super-user editor-agent scene, loaded into the Bevy engine as a portable experience. */
  bevySystemScene: string | null;
  /**
   * Renderer to mount (a registered plugin id, e.g. "babylon" | "bevy"). Overrides the localStorage preference when set.
   */
  renderer: string | null;
  uiEditorEnabled: boolean;
  uiEditorSupported: boolean;
  uiDesignerOpen: boolean;
};

export type GlobalWithConfig = typeof globalThis & {
  InspectorConfig?: Partial<InspectorConfig>;
};

export const CONTENT_URL = version.includes('commit')
  ? 'https://builder-items.decentraland.zone'
  : 'https://builder-items.decentraland.org';

export const CATALYST_BASE_URL = 'https://peer.decentraland.org';

/** The default `marketplaceApiUrl`: testnet in development builds, as `CONTENT_URL` is. */
export const MARKETPLACE_API_URL = version.includes('commit')
  ? 'https://marketplace-api.decentraland.zone'
  : 'https://marketplace-api.decentraland.org';

function readBoolParam(
  params: URLSearchParams,
  key: string,
  fallback: boolean | undefined,
  defaultValue: boolean = INSPECTOR_DEV_PARSER,
): boolean {
  if (params.has(key)) return params.get(key) === 'true';
  return fallback ?? defaultValue;
}

export function getConfig(): InspectorConfig {
  const config = (globalThis as GlobalWithConfig).InspectorConfig;
  const params = new URLSearchParams(globalThis?.location?.search || '');
  return {
    dataLayerRpcWsUrl:
      params.get('ws') || params.get('dataLayerRpcWsUrl') || config?.dataLayerRpcWsUrl || null,
    dataLayerRpcParentUrl:
      params.get('parent') ||
      params.get('dataLayerRpcParentUrl') ||
      config?.dataLayerRpcParentUrl ||
      null,
    binIndexJsUrl: params.get('binIndexJsUrl') || config?.binIndexJsUrl || null,
    disableSmartItems: params.has('disableSmartItems') || !!config?.disableSmartItems,
    contentUrl: params.get('contentUrl') || config?.contentUrl || CONTENT_URL,
    segmentAppId: params.get('segmentAppId') || config?.segmentAppId || null,
    segmentUserId: params.get('segmentUserId') || config?.segmentUserId || null,
    segmentKey: params.get('segmentKey') || config?.segmentKey || null,
    projectId: params.get('projectId') || config?.projectId || null,
    catalystBaseUrl: params.get('catalystBaseUrl') || config?.catalystBaseUrl || CATALYST_BASE_URL,
    marketplaceApiUrl:
      params.get('marketplaceApiUrl') || config?.marketplaceApiUrl || MARKETPLACE_API_URL,
    bevyRealm: params.get('bevyRealm') || config?.bevyRealm || null,
    bevyPosition: params.get('bevyPosition') || config?.bevyPosition || null,
    bevySystemScene: params.get('bevySystemScene') || config?.bevySystemScene || null,
    renderer: params.get('renderer') || config?.renderer || null,
    uiEditorEnabled: readBoolParam(params, 'uiEditorEnabled', config?.uiEditorEnabled),
    uiEditorSupported: readBoolParam(params, 'uiEditorSupported', config?.uiEditorSupported),
    uiDesignerOpen: readBoolParam(params, 'uiDesignerOpen', config?.uiDesignerOpen, false),
  };
}
