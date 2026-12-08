import type { Outdated } from '/shared/types/npm';

import { invoke } from './ipc';

export async function install(path: string, packages: string[] = []): Promise<void> {
  await invoke('npm.install', path, packages);
}

export async function updateUnguardedProtocol(path: string): Promise<boolean> {
  return invoke('npm.updateUnguardedProtocol', path);
}

export async function getOutdatedDeps(path: string, packages: string[] = []): Promise<Outdated> {
  return invoke('npm.getOutdatedDeps', path, packages);
}

export async function getContextFiles(path: string): Promise<void> {
  await invoke('npm.getContextFiles', path);
}
