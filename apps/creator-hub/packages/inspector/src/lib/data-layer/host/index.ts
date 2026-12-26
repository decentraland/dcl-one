import type { IEngine, IEntityContainer, OnChangeFunction } from '@dcl/ecs';
import { initComponents } from '@dcl/asset-packs';
import type { DataLayerRpcClient, DataLayerRpcServer, FileSystemInterface } from '../types';
import { isStaged } from '../../sdk/stage';
import { DocumentProvider } from './document-provider';
import { initRpcMethods } from './rpc-methods';
import { createStream } from './stream';
import { createEngineContext } from './utils/engine';

export * from './utils/engine';
export * from './utils/engine-to-composite';

export type DataLayerHost = {
  rpcMethods: DataLayerRpcServer;
  engine: IEngine;
};

/**
 * This RpcClient creates internally the server, implementing its own file system interface and engine.
 * @param fs
 * @returns
 */

export async function createDataLayerHost(fs: FileSystemInterface): Promise<DataLayerHost> {
  const callbackFunctions: OnChangeFunction[] = [];
  function addEngineListener(func: OnChangeFunction) {
    callbackFunctions.push(func);
  }
  const { engine } = createEngineContext({
    onChangeFunction: (entity, operation, component, componentValue) => {
      callbackFunctions.forEach(func => func(entity, operation, component, componentValue));
    },
  });
  Object.assign(globalThis, { dataLayerEngine: engine });

  const rpcMethods = await initRpcMethods(fs, engine, addEngineListener);

  return {
    rpcMethods,
    engine,
  };
}

/** Holds something else than the scene, with an undo history of its own. The files are the same. */
export type DocumentHost = {
  dataLayer: DataLayerRpcClient;
  engine: IEngine;
  /** Only what is on the stage. The rest is about the document as a whole. */
  stageStream: DataLayerRpcClient['crdtStream'];
  settle(): Promise<void>;
  clearHistory(): void;
};

export type DocumentOptions = {
  entityContainer: IEntityContainer;
  /** Puts the contents in, which can't be undone. */
  fill: (engine: IEngine) => void;
  /** Called after each edit, undo and redo. */
  onChange: () => void;
};

export async function createDocumentHost(
  fs: FileSystemInterface,
  { entityContainer, fill, onChange }: DocumentOptions,
): Promise<DocumentHost> {
  const listeners: OnChangeFunction[] = [];
  const { engine } = createEngineContext({
    entityContainer,
    onChangeFunction: (...change) => listeners.forEach(listener => listener(...change)),
  });
  fill(engine);
  // What the panels expect to be there, such as the actions that smart items can do.
  initComponents(engine);
  await engine.update(1);
  const methods = await initRpcMethods(
    fs,
    engine,
    listener => listeners.push(listener),
    new DocumentProvider(engine, onChange),
  );
  return {
    dataLayer: methods as unknown as DataLayerRpcClient,
    engine,
    stageStream: iter => createStream(iter, { engine }, update => update(), isStaged),
    settle: methods.settle,
    clearHistory: methods.clearHistory,
  };
}

/** What a data layer in this page can do on top of the ones behind a connection. */
export type LocalDataLayer = DataLayerRpcClient & {
  fs: FileSystemInterface;
  openDocument(options: DocumentOptions): Promise<DocumentHost>;
};

export const canOpenDocuments = (dataLayer: DataLayerRpcClient): dataLayer is LocalDataLayer =>
  'openDocument' in dataLayer;

export async function createLocalDataLayer(fs: FileSystemInterface): Promise<LocalDataLayer> {
  const { rpcMethods } = await createDataLayerHost(fs);
  return Object.assign(rpcMethods as DataLayerRpcClient, {
    fs,
    openDocument: (options: DocumentOptions) => createDocumentHost(fs, options),
  });
}
