import { afterEach, describe, expect, it, vi } from 'vitest';

import { buildInspectorUrl } from './inspectorUrl';

import type { Project, ProjectInfo } from '/shared/types/projects';

import type { InspectorUrlInput } from './inspectorUrl';

function baseInput(overrides: Partial<InspectorUrlInput> = {}): InspectorUrlInput {
  return {
    inspectorPort: 8000,
    locale: 'en',
    useBevy: false,
    supportsUiDesigner: true,
    bevyRealm: null,
    project: undefined,
    userId: null,
    ...overrides,
  };
}

function buildParams(overrides: Partial<InspectorUrlInput> = {}): URLSearchParams {
  return new URLSearchParams(new URL(buildInspectorUrl(baseInput(overrides))).search);
}

function fakeProject(info: Partial<ProjectInfo> = {}): Project {
  return {
    id: 'project-1',
    scene: { base: '10,20', parcels: ['10,20'] },
    info: { id: 'project-1', skipPublishWarning: false, ...info },
  } as unknown as Project;
}

describe('buildInspectorUrl', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe('when building the url with the default input', () => {
    it('should enable the UI editor', () => {
      expect(buildParams().get('uiEditorEnabled')).toBe('true');
    });

    it('should point the inspector at the host window for the scene RPC channel', () => {
      expect(buildParams().has('dataLayerRpcParentUrl')).toBe(true);
    });

    it('should tell the inspector where to load the asset packs bundle', () => {
      expect(buildParams().has('binIndexJsUrl')).toBe(true);
    });

    it('should identify the host application to analytics', () => {
      expect(buildParams().get('segmentAppId')).toBe('creator-hub');
    });
  });

  it('should tell the inspector the language of the app', () => {
    expect(buildParams({ locale: 'ja' }).get('locale')).toBe('ja');
  });

  describe("when the scene's sdk does not support the UI designer", () => {
    it('should still enable the UI editor', () => {
      expect(buildParams({ supportsUiDesigner: false }).get('uiEditorEnabled')).toBe('true');
    });

    it('should report the UI editor as unsupported', () => {
      expect(buildParams({ supportsUiDesigner: false }).get('uiEditorSupported')).toBe('false');
    });
  });

  describe("when the scene's sdk supports the UI designer", () => {
    it('should report the UI editor as supported', () => {
      expect(buildParams({ supportsUiDesigner: true }).get('uiEditorSupported')).toBe('true');
    });
  });

  describe('when the host selects the bevy renderer', () => {
    it('should tell the inspector to use bevy', () => {
      expect(buildParams({ useBevy: true }).get('renderer')).toBe('bevy');
    });
  });

  describe('when the host selects the bevy renderer with a live realm', () => {
    const bevyRealm = { url: 'https://realm.example', wsUrl: 'ws://localhost:9000' };

    it('should route the data layer through the realm websocket', () => {
      expect(buildParams({ useBevy: true, bevyRealm }).get('dataLayerRpcWsUrl')).toBe(
        'ws://localhost:9000',
      );
    });

    it('should let the inspector save the scene itself when the realm does not', () => {
      const params = buildParams({ useBevy: true, bevyRealm: { url: bevyRealm.url } });
      expect(params.has('dataLayerRpcWsUrl')).toBe(false);
      expect(params.get('bevyRealm')).toBe('https://realm.example');
    });

    it("should not have it replace the scene's bundle then", () => {
      const params = buildParams({ useBevy: true, bevyRealm: { url: bevyRealm.url } });
      expect(params.has('binIndexJsUrl')).toBe(false);
    });

    it('should pass the realm url to the engine', () => {
      expect(buildParams({ useBevy: true, bevyRealm }).get('bevyRealm')).toBe(
        'https://realm.example',
      );
    });

    it("should place the engine at the scene's base parcel", () => {
      expect(
        buildParams({ useBevy: true, bevyRealm, project: fakeProject() }).get('bevyPosition'),
      ).toBe('10,20');
    });

    it('should point the engine at the editor agent scene', () => {
      expect(buildParams({ useBevy: true, bevyRealm }).has('bevySystemScene')).toBe(true);
    });
  });

  describe('when the host selects the babylon renderer', () => {
    it('should tell the inspector to use babylon', () => {
      expect(buildParams({ useBevy: false }).get('renderer')).toBe('babylon');
    });
  });

  describe('when the dev asset catalog is enabled', () => {
    it('should point the inspector at the development CDN', () => {
      expect(buildParams({ useDevAssetCatalog: true }).get('contentUrl')).toBe(
        'https://builder-items.decentraland.zone',
      );
    });

    it('should win over the content url set at build time', () => {
      vi.stubEnv('VITE_ASSET_PACKS_CONTENT_URL', 'http://localhost:9000/asset-packs');

      expect(buildParams({ useDevAssetCatalog: true }).get('contentUrl')).toBe(
        'https://builder-items.decentraland.zone',
      );
    });
  });

  describe('when the dev asset catalog is disabled', () => {
    it('should name the production CDN, since a test build defaults to the development one', () => {
      vi.stubEnv('VITE_ASSET_PACKS_CONTENT_URL', '');

      expect(buildParams({ useDevAssetCatalog: false }).get('contentUrl')).toBe(
        'https://builder-items.decentraland.org',
      );
    });

    it('should use the content url set at build time', () => {
      vi.stubEnv('VITE_ASSET_PACKS_CONTENT_URL', 'http://localhost:9000/asset-packs');

      expect(buildParams({ useDevAssetCatalog: false }).get('contentUrl')).toBe(
        'http://localhost:9000/asset-packs',
      );
    });
  });

  describe('when experimental tools are turned on', () => {
    it('should list them for the inspector', () => {
      const params = buildParams({ experimentalTools: ['dcl.terrain', 'dcl.levels'] });
      expect(params.get('experimentalTools')).toBe('dcl.terrain,dcl.levels');
    });

    it('should leave the parameter out when none are on', () => {
      expect(buildParams({ experimentalTools: [] }).has('experimentalTools')).toBe(false);
    });
  });

  describe('when a project is open', () => {
    it('should identify the project to the inspector', () => {
      expect(buildParams({ project: fakeProject() }).get('projectId')).toBe('project-1');
    });

    it('should start in 3D when the project has no persisted 2D mode', () => {
      expect(buildParams({ project: fakeProject() }).get('uiDesignerOpen')).toBe('false');
    });

    it('should start in 2D when the project persisted the UI designer as open', () => {
      expect(
        buildParams({ project: fakeProject({ uiDesignerOpen: true }) }).get('uiDesignerOpen'),
      ).toBe('true');
    });

    it('should identify the user to analytics', () => {
      expect(buildParams({ project: fakeProject(), userId: 'user-1' }).get('segmentUserId')).toBe(
        'user-1',
      );
    });
  });
});
