import path from 'path';
import { MY_LEVELS_DIRECTORY } from '/shared/paths';
import { invoke } from '../services/ipc';

export async function getPath() {
  const userDataPath = await invoke('electron.getUserDataPath');
  return path.join(userDataPath, MY_LEVELS_DIRECTORY);
}
