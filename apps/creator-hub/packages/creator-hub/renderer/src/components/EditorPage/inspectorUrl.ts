import { RENDERER } from '/shared/types/settings';

import type { RealmUrls } from '/shared/types/ipc';
import type { Project } from '/shared/types/projects';
import type { Locale } from '/shared/types/translation';

// Development smart-item CDN. Assets uploaded from a PR via `/upload-assets` land here, so a
// non-production build can point the inspector at it to test them before merge.
const DEV_ASSET_CONTENT_URL = 'https://builder-items.decentraland.zone';
const PROD_ASSET_CONTENT_URL = 'https://builder-items.decentraland.org';

export type InspectorUrlInput = {
  inspectorPort: number;
  useBevy: boolean;
  supportsUiDesigner: boolean;
  bevyRealm: RealmUrls | null;
  project: Project | undefined;
  userId: string | null;
  // When true, override the content URL with the dev CDN. The caller must gate this on a
  // non-production build; this function trusts the flag.
  useDevAssetCatalog?: boolean;
  // Ids of the experimental editor tools to turn on, such as `dcl.terrain`.
  experimentalTools?: string[];
  // Language of the editor's texts.
  locale: Locale;
};

/** Builds the inspector iframe URL, including every host-supplied config query param. */
export function buildInspectorUrl({
  inspectorPort,
  useBevy,
  supportsUiDesigner,
  bevyRealm,
  project,
  userId,
  useDevAssetCatalog,
  experimentalTools = [],
  locale,
}: InspectorUrlInput): string {
  const htmlUrl = `http://localhost:${import.meta.env.VITE_INSPECTOR_PORT || inspectorPort}`;
  let binIndexJsUrl = `${htmlUrl}/bin/index.js`;

  const params = new URLSearchParams();

  params.append('renderer', useBevy ? RENDERER.BEVY : RENDERER.BABYLON);

  params.append('locale', locale);

  params.append('uiEditorEnabled', 'true');
  params.append('uiEditorSupported', String(supportsUiDesigner));

  params.append('dataLayerRpcParentUrl', window.location.origin);

  if (useBevy && bevyRealm) {
    // Without this URL the inspector saves the scene itself, as it does with Babylon.
    if (bevyRealm.wsUrl) params.append('dataLayerRpcWsUrl', bevyRealm.wsUrl);
    params.append('bevyRealm', bevyRealm.url);
    if (project) {
      params.append('bevyPosition', project.scene.base);
    }
    params.append(
      'bevySystemScene',
      import.meta.env.VITE_BEVY_SYSTEM_SCENE || `${htmlUrl}/bevy-agent/bevy-agent`,
    );
  }

  // The dev-CDN toggle (non-production only) wins over the build-time env override.
  if (useDevAssetCatalog) {
    params.append('contentUrl', DEV_ASSET_CONTENT_URL);
  } else {
    // Always named: without it, the inspector of a pull request's build picks the development CDN.
    params.append(
      'contentUrl',
      import.meta.env.VITE_ASSET_PACKS_CONTENT_URL || PROD_ASSET_CONTENT_URL,
    );
  }

  if (import.meta.env.VITE_ASSET_PACKS_JS_PORT && import.meta.env.VITE_ASSET_PACKS_JS_PATH) {
    const b64 = btoa(import.meta.env.VITE_ASSET_PACKS_JS_PATH);
    binIndexJsUrl = `http://localhost:${import.meta.env.VITE_ASSET_PACKS_JS_PORT}/content/contents/b64-${b64}`;
  }

  // An inspector that saves the scene also writes this bundle to `bin/index.js`, where a Bevy
  // realm builds the scene's own.
  if (!bevyRealm || bevyRealm.wsUrl) params.append('binIndexJsUrl', binIndexJsUrl);

  if (experimentalTools.length > 0) {
    params.append('experimentalTools', experimentalTools.join(','));
  }

  if (import.meta.env.VITE_SEGMENT_INSPECTOR_API_KEY) {
    params.append('segmentKey', import.meta.env.VITE_SEGMENT_INSPECTOR_API_KEY);
  }

  params.append('segmentAppId', 'creator-hub');
  if (userId) {
    params.append('segmentUserId', userId);
  }
  if (project) {
    params.append('projectId', project.id);
    params.append('uiDesignerOpen', String(project.info.uiDesignerOpen ?? false));
  }

  return `${htmlUrl}?${params}`;
}
