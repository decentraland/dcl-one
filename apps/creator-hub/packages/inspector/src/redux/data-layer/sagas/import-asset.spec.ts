import { expectSaga } from 'redux-saga-test-plan';
import * as matchers from 'redux-saga-test-plan/matchers';
import { throwError } from 'redux-saga-test-plan/providers';
import type { IDataLayer } from '..';
import { ErrorType, error, getAssetCatalog, getDataLayerInterface, importAsset } from '..';
import { requestThumbnail } from '../../app';
import { importAssetSaga } from './import-asset';

describe('importAssetSaga', () => {
  const path = 'assets/Models/rock/rock.glb';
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

  describe('when the imported model has no picture', () => {
    it('should request a thumbnail of it and reload the asset catalog', () =>
      saga()
        .put(requestThumbnail(path))
        .put(getAssetCatalog())
        .dispatch(importAsset({ ...request, drawThumbnailOf: path }))
        .silentRun());

    it('should request none when the import fails, since no new file was written', () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      return expectSaga(importAssetSaga, importAsset.type)
        .provide([
          [matchers.call.fn(getDataLayerInterface), dataLayer],
          [matchers.call.fn(importFile), throwError(new Error('EACCES'))],
        ])
        .put(error({ error: ErrorType.ImportAsset }))
        .not.put(requestThumbnail(path))
        .dispatch(importAsset({ ...request, drawThumbnailOf: path }))
        .silentRun();
    });
  });

  describe('when the import asks for no thumbnail', () => {
    it('should only reload the asset catalog', () =>
      saga()
        .put(getAssetCatalog())
        .not.put.actionType(requestThumbnail.type)
        .dispatch(importAsset(request))
        .silentRun());
  });
});
