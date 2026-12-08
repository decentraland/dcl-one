import { join } from 'path';
import fs from 'fs/promises';

import type { Child, StreamType } from './bin';
import { createLineBuffer } from './bevy-realm-build-events';

const SERVER_LINE = /\[Server\]|Multiplayer Server/;

// Server lines a console opened later replays; the realm's own buffer is mostly build lines.
const MAX_BACKLOG_LINES = 500;

export const NO_SERVER_FLAG = '--no-server';

// The flag as the start command's `arg` spec declares it (not a substring match).
const NO_SERVER_SPEC = /['"]--no-server['"]\s*:\s*Boolean/;

export async function spawnsMultiplayerServer(path: string): Promise<boolean> {
  const startCommand = await fs
    .readFile(join(path, 'node_modules', '@dcl/sdk-commands/dist/commands/start/index.js'), 'utf-8')
    .catch(() => '');
  return NO_SERVER_SPEC.test(startCommand);
}

export function usesRealmServer(preview: Child): boolean {
  return preview.args.includes(NO_SERVER_FLAG);
}

// One scene room takes one server. cli.ts records a preview's own server here; bevy-realm.ts reads it.
const previewServers = new Map<string, Child>();

export function setPreviewServer(path: string, preview: Child | undefined): void {
  if (preview) previewServers.set(path, preview);
  else previewServers.delete(path);
}

export function previewRunsServer(path: string): boolean {
  return !!previewServers.get(path)?.alive();
}

export const REALM_SERVER_STOPPED = "⚠️ WARNING! The editor's Multiplayer Server stopped.";
export const REALM_SERVER_RESTARTING = 'Creator Hub is restarting it.';
export const REALM_SERVER_UNAVAILABLE = 'It cannot run on this computer.';
export const REALM_SERVER_PREVIEW_HINT =
  'Press Preview again to run the scene with its own Multiplayer Server.';

type Listener = (text: string) => void;
type Channel = { backlog: string[]; listeners: Set<Listener> };

const channels = new Map<string, Channel>();

function getChannel(path: string): Channel {
  let channel = channels.get(path);
  if (!channel) {
    channel = { backlog: [], listeners: new Set() };
    channels.set(path, channel);
  }
  return channel;
}

function toText(lines: string[]): string {
  return lines.map(line => `${line}\n`).join('');
}

function publish(path: string, lines: string[]): void {
  const channel = getChannel(path);
  channel.backlog.push(...lines);
  channel.backlog.splice(0, Math.max(0, channel.backlog.length - MAX_BACKLOG_LINES));
  const text = toText(lines);
  for (const listener of channel.listeners) listener(text);
}

export function captureRealmServerLogs(path: string, child: Child): void {
  getChannel(path).backlog = [];
  // One line buffer per stream: a stderr chunk arriving inside a stdout line must not cut it.
  const streams: StreamType[] = ['stdout', 'stderr'];
  for (const type of streams) {
    const lines = createLineBuffer();
    child.on(
      /(.*)/,
      data => {
        if (!data) return;
        const serverLines = lines.push(data).filter(line => SERVER_LINE.test(line));
        if (serverLines.length > 0) publish(path, serverLines);
      },
      { type, sanitize: false },
    );
  }
}

export function realmServerStopped(path: string, next?: string): void {
  publish(path, next ? [REALM_SERVER_STOPPED, next] : [REALM_SERVER_STOPPED]);
}

export function subscribeRealmServerLogs(path: string, listener: Listener): () => void {
  const { listeners } = getChannel(path);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getRealmServerBacklog(path: string): string {
  return toText(channels.get(path)?.backlog ?? []);
}
