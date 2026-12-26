import { createFileSystemInterface } from '../../logic/file-system-interface';
import { createLocalDataLayer } from '../host';
import type { DataLayerRpcClient } from '../types';
import { createIframeScene } from '../../rpc/scene';
import { wireParentBridges } from './parent-bridges';

export async function createIframeDataLayerRpcClient(origin: string): Promise<DataLayerRpcClient> {
  const storage = wireParentBridges(origin);
  createIframeScene(origin);

  return createLocalDataLayer(createFileSystemInterface(storage));
}
