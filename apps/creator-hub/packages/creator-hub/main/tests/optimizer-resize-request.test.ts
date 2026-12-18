import { describe, expect, it } from 'vitest';

import { assertResizeRequest } from '../src/modules/optimizer/resize-request';

const texture = (overrides: object = {}) => ({
  data: new Uint8Array([1, 2, 3]),
  width: 512,
  height: 256,
  alpha: 'data',
  ...overrides,
});

describe('assertResizeRequest', () => {
  describe('when every texture asks for a power-of-two size of 1024 at most', () => {
    it('should accept the request', () => {
      expect(() =>
        assertResizeRequest([texture(), texture({ width: 1, height: 1024, alpha: 'coverage' })]),
      ).not.toThrow();
    });
  });

  describe('when a texture asks for a side larger than 1024', () => {
    it('should refuse the request', () => {
      expect(() => assertResizeRequest([texture({ width: 2 ** 20 })])).toThrow(/power of two/);
    });
  });

  describe('when a texture asks for a side that is not a power of two', () => {
    it('should refuse the request', () => {
      expect(() => assertResizeRequest([texture({ height: 300 })])).toThrow(/power of two/);
    });
  });

  describe('when a texture asks for a side that is not a positive whole number', () => {
    it.each([0, -512, 512.5, Number.NaN, '512'])('should refuse %s', side => {
      expect(() => assertResizeRequest([texture({ width: side })])).toThrow(/power of two/);
    });
  });

  describe('when a texture has no image data', () => {
    it('should refuse the request', () => {
      expect(() => assertResizeRequest([texture({ data: 'abc' })])).toThrow(/image data/);
    });
  });

  describe('when a texture names an unknown alpha kind', () => {
    it('should refuse the request', () => {
      expect(() => assertResizeRequest([texture({ alpha: 'other' })])).toThrow(/alpha/);
    });
  });

  describe('when a texture is larger than a file the import takes', () => {
    it('should refuse the request', () => {
      const data = new Uint8Array(50 * 1024 * 1024 + 1);
      expect(() => assertResizeRequest([texture({ data })])).toThrow(/50 MB/);
    });
  });

  describe('when the textures are larger together than a request may be', () => {
    it('should refuse the request', () => {
      const data = new Uint8Array(40 * 1024 * 1024);
      expect(() => assertResizeRequest(Array.from({ length: 7 }, () => texture({ data })))).toThrow(
        /256 MB/,
      );
    });
  });

  describe('when the request is not a list', () => {
    it('should refuse it', () => {
      expect(() => assertResizeRequest({ textures: [] })).toThrow(/list/);
    });
  });

  describe('when the request holds more textures than a model could need', () => {
    it('should refuse it', () => {
      expect(() => assertResizeRequest(Array.from({ length: 257 }, () => texture()))).toThrow(
        /256/,
      );
    });
  });
});
