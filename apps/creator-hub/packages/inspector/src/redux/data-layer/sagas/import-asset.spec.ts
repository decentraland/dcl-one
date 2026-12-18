import { expectSaga } from 'redux-saga-test-plan';
import * as matchers from 'redux-saga-test-plan/matchers';
import { throwError } from 'redux-saga-test-plan/providers';
import type { IDataLayer } from '..';
import { ErrorType, error, getAssetCatalog, getDataLayerInterface, importAsset } from '..';
import { modelImported } from '../../app';
import { importAssetSaga } from './import-asset';

describe('importAssetSaga', () => {
  const path = 'assets/Models/rock/rock.glb';
  const model = { path, drawThumbnail: true };
  const importFile = vi.fn();
  const dataLayer = { importAsset: importFile } as unknown as IDataLayer;
  const request = {
    content: new Map([['rock.glb', new Uint8Array([1])]]),
    basePath: 'assets',
    assetPackageName: 'Models/rock',
  };
  const saga = () =>
    expectSaga(importAssetSaga, importAsset.type).provide([
      [matchers.call.fn(getDataLayerInterface), dataLayer],
      [matchers.call.fn(importFile), {}],
    ]);

  describe('when the import writes a model', () => {
    it('should report it as imported and reload the asset catalog', () =>
      saga()
        .put(modelImported(model))
        .put(getAssetCatalog())
        .dispatch(importAsset({ ...request, model }))
        .silentRun());

    it('should not when the import fails, since no new file was written', () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      return expectSaga(importAssetSaga, importAsset.type)
        .provide([
          [matchers.call.fn(getDataLayerInterface), dataLayer],
          [matchers.call.fn(importFile), throwError(new Error('EACCES'))],
        ])
        .put(error({ error: ErrorType.ImportAsset }))
        .not.put(modelImported(model))
        .dispatch(importAsset({ ...request, model }))
        .silentRun();
    });
  });

  describe('when the import writes no model', () => {
    it('should only reload the asset catalog', () =>
      saga()
        .put(getAssetCatalog())
        .not.put.actionType(modelImported.type)
        .dispatch(importAsset(request))
        .silentRun());
  });
});
