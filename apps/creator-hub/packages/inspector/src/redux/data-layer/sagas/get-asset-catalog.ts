import { all, call, put } from 'redux-saga/effects';

import type { IDataLayer } from '../';
import { ErrorType, error, getDataLayerInterface } from '../';
import type { ProjectFiles } from '../../app';
import { updateAssetCatalog, updateProjectFiles } from '../../app';
import type { AssetCatalogResponse } from '../../../lib/data-layer/remote-data-layer';
import type { CustomAsset } from '../../../lib/logic/catalog';
import { HIDDEN_PROJECT_PATTERNS } from '../../../lib/logic/project-files';

/**
 * The files of the scene folder, through methods every data-layer host has (a host bundled in an
 * older `@dcl/sdk-commands` serves the Bevy editor). Null when they can't be read, so the panel
 * keeps what it showed.
 */
async function listProjectFiles(dataLayer: NonNullable<IDataLayer>): Promise<ProjectFiles | null> {
  try {
    const [{ files }, dclIgnore] = await Promise.all([
      dataLayer.getFilesSizes({ path: '', ignore: HIDDEN_PROJECT_PATTERNS }),
      dataLayer
        .getFile({ path: '.dclignore' })
        .then(({ content }) => new TextDecoder().decode(content))
        .catch(() => null),
    ]);
    if (!files.length) return null;
    return { paths: files.map(file => file.path.replace(/^\.?\//, '')), dclIgnore };
  } catch (e) {
    console.warn('Could not list the scene folder', e);
    return null;
  }
}

export function* getAssetCatalogSaga() {
  const dataLayer: IDataLayer = yield call(getDataLayerInterface);
  if (!dataLayer) return;
  try {
    const [assets, customAssetBuffers, projectFiles]: [
      AssetCatalogResponse,
      { assets: { data: Uint8Array }[] },
      ProjectFiles | null,
    ] = yield all([
      call(dataLayer.getAssetCatalog, {}),
      call(dataLayer.getCustomAssets, {}),
      call(listProjectFiles, dataLayer),
    ]);
    const customAssets: CustomAsset[] = customAssetBuffers.assets.map(buffer =>
      JSON.parse(new TextDecoder().decode(buffer.data)),
    );
    yield put(updateAssetCatalog({ assets, customAssets }));
    if (projectFiles) yield put(updateProjectFiles(projectFiles));
  } catch (e) {
    yield put(error({ error: ErrorType.GetAssetCatalog }));
  }
}
