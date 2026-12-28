import { afterEach, describe, expect, it, vi } from 'vitest';

import { DEFAULT_CONFIG } from '/shared/types/config';

import { getPreviewStartOptions } from './previewStartOptions';

const buildMode = vi.hoisted(() => ({ IS_NON_PRODUCTION_BUILD: true }));
vi.mock('/@/modules/buildMode', () => buildMode);

const { previewOptions } = DEFAULT_CONFIG.settings;

describe('getPreviewStartOptions', () => {
  afterEach(() => {
    buildMode.IS_NON_PRODUCTION_BUILD = true;
  });

  describe('when the build is not a production release', () => {
    it('should pass the saved preview options and the dcl.dev/play setting', () => {
      expect(getPreviewStartOptions({ previewOptions, useDclDevPlay: true })).toEqual({
        ...previewOptions,
        useDclDevPlay: true,
      });
    });

    it('should leave dcl.dev/play off when the setting was never saved', () => {
      expect(getPreviewStartOptions({ previewOptions }).useDclDevPlay).toBe(false);
    });
  });

  describe('when the build is a production release', () => {
    it('should leave dcl.dev/play off even when the setting was saved as on', () => {
      buildMode.IS_NON_PRODUCTION_BUILD = false;

      expect(getPreviewStartOptions({ previewOptions, useDclDevPlay: true }).useDclDevPlay).toBe(
        false,
      );
    });
  });
});
