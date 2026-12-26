import { call, select } from 'redux-saga/effects';

import { selectEngines } from '..';
import { connectCrdtToEngine } from '../../../lib/sdk/connect-stream';
import { isSceneEntity } from '../../../lib/sdk/stage';
import type { IDataLayer } from '../../data-layer';
import { getDataLayerInterface } from '../../data-layer';

export function* connectStream() {
  const engines: ReturnType<typeof selectEngines> = yield select(selectEngines);
  const dataLayer: IDataLayer = yield call(getDataLayerInterface);

  if (!dataLayer || !engines.inspector || !engines.renderer) return;

  yield call(connectCrdtToEngine, engines.inspector, dataLayer.crdtStream, 'Inspector');
  // The renderer also draws the blueprints that are open, which the scene doesn't hold.
  yield call(
    connectCrdtToEngine,
    engines.renderer,
    dataLayer.crdtStream,
    'Renderer',
    isSceneEntity,
  );
}
