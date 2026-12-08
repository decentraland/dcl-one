import fs from 'fs';
import path from 'path';
import { app } from 'electron';
import log from 'electron-log/main';

import { AI_EXTERNAL_ACCESS_CHANGED, AI_EXTERNAL_ACCESS_REQUESTED } from '/shared/types/ipc';
import { MAIN_WINDOW_ID } from '../mainWindow';
import { getConfig } from './config';
import { getUserDataPath } from './electron';
import { ensureGitignored, readJsonObject } from './project-config-files';
import {
  getExternalMcpInfo,
  type SceneMcpInfo,
  setExternalMcpAccess,
  setSceneMcpProject,
} from './scene-mcp';
import { getWindow } from './window';

export const MCP_SERVER_NAME = 'creator-hub';
export const CLAUDE_MCP_CONFIG_FILE = '.mcp.json';
export const MCP_DISCOVERY_FILE = 'mcp-server.json';
export const MCP_ACCESS_REQUEST_FILE = 'mcp-server.request';

export interface McpDiscoveryInfo extends SceneMcpInfo {
  pid: number;
  startedAt: string;
  version: string;
}

// A `.mcp.json` the Hub wrote holds exactly one server, ours, pointing at localhost. Anything
// else is the creator's.
export function isOwnClaudeMcpConfig(file: string): boolean {
  if (!fs.existsSync(file)) return false;
  const config = readJsonObject(file);
  if (Object.keys(config).length !== 1) return false;
  const servers = config.mcpServers;
  if (servers === null || typeof servers !== 'object' || Array.isArray(servers)) return false;
  const names = Object.keys(servers);
  if (names.length !== 1 || names[0] !== MCP_SERVER_NAME) return false;
  const entry = (servers as Record<string, { url?: unknown }>)[MCP_SERVER_NAME];
  return typeof entry?.url === 'string' && entry.url.startsWith('http://127.0.0.1:');
}

// Claude Code reads `<project>/.mcp.json` at session start. The port and token change per launch, so it is rewritten each
// time: gitignored before it exists, mode 0600. Returns false, writing nothing, when the creator has their own `.mcp.json`.
export function writeClaudeMcpConfig(projectDir: string, mcp: SceneMcpInfo): boolean {
  const file = path.join(projectDir, CLAUDE_MCP_CONFIG_FILE);
  if (fs.existsSync(file) && !isOwnClaudeMcpConfig(file)) return false;
  ensureGitignored(projectDir, CLAUDE_MCP_CONFIG_FILE, {
    comment: 'Creator Hub — holds a local connection token, do not commit',
  });
  const config = {
    mcpServers: {
      [MCP_SERVER_NAME]: {
        type: 'http',
        url: mcp.url,
        headers: { Authorization: `Bearer ${mcp.token}` },
      },
    },
  };
  // Through a temp file so the 0600 mode applies even when replacing last run's file.
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
  return true;
}

export function removeClaudeMcpConfig(projectDir: string): void {
  const file = path.join(projectDir, CLAUDE_MCP_CONFIG_FILE);
  if (isOwnClaudeMcpConfig(file)) fs.rmSync(file, { force: true });
}

export function discoveryFilePath(userDataDir: string = getUserDataPath()): string {
  return path.join(userDataDir, MCP_DISCOVERY_FILE);
}

export function accessRequestFilePath(userDataDir: string = getUserDataPath()): string {
  return path.join(userDataDir, MCP_ACCESS_REQUEST_FILE);
}

// `pid`, `startedAt` and `version` tell a reader a live file from one a crashed Hub left. A stale file is overwritten on the next grant.
export function writeMcpDiscoveryFile(file: string, info: McpDiscoveryInfo): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // Write-then-rename so a reader never sees a half-written file; the temp file carries the
  // 0600 mode across the rename.
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(info, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export function removeMcpDiscoveryFile(file: string): void {
  fs.rmSync(file, { force: true });
}

let openProjectDir: string | null = null;
const scenesWithConfig = new Set<string>();
let grantedAt: string | null = null;
let pendingAccessRequest = false;

async function exposeEnabled(): Promise<boolean> {
  try {
    return (await getConfig()).settings.exposeMcpServer === true;
  } catch (e) {
    log.warn('[MCP] could not read settings, not exposing the server:', e);
    return false;
  }
}

function publishSceneConfig(projectDir: string, mcp: SceneMcpInfo): void {
  try {
    if (writeClaudeMcpConfig(projectDir, mcp)) scenesWithConfig.add(projectDir);
    else log.info(`[MCP] ${projectDir} has its own ${CLAUDE_MCP_CONFIG_FILE}; leaving it alone`);
  } catch (e) {
    log.warn(`[MCP] could not write ${CLAUDE_MCP_CONFIG_FILE} into ${projectDir}:`, e);
  }
}

function withdrawSceneConfig(projectDir: string): void {
  try {
    removeClaudeMcpConfig(projectDir);
  } catch (e) {
    log.warn(`[MCP] could not remove ${CLAUDE_MCP_CONFIG_FILE} from ${projectDir}:`, e);
  }
  scenesWithConfig.delete(projectDir);
}

async function externalInfo(): Promise<SceneMcpInfo | null> {
  try {
    return await getExternalMcpInfo();
  } catch (e) {
    log.warn('[MCP] server unavailable, nothing to publish for outside agents:', e);
    return null;
  }
}

async function publish(): Promise<void> {
  setExternalMcpAccess(true);
  pendingAccessRequest = false;
  const mcp = await externalInfo();
  if (mcp === null) return;
  grantedAt ??= new Date().toISOString();
  try {
    writeMcpDiscoveryFile(discoveryFilePath(), {
      ...mcp,
      pid: process.pid,
      startedAt: grantedAt,
      version: app.getVersion(),
    });
  } catch (e) {
    log.warn('[MCP] could not write the discovery file:', e);
  }
  if (openProjectDir !== null) publishSceneConfig(openProjectDir, mcp);
  notifyRenderer(AI_EXTERNAL_ACCESS_CHANGED);
}

function withdraw(): void {
  setExternalMcpAccess(false);
  grantedAt = null;
  clearMcpDiscovery();
  notifyRenderer(AI_EXTERNAL_ACCESS_CHANGED);
}

function notifyRenderer(channel: string): void {
  const win = getWindow(MAIN_WINDOW_ID);
  if (win !== undefined && !win.isDestroyed()) win.webContents.send(channel);
}

export async function initMcpDiscovery(): Promise<void> {
  if (await exposeEnabled()) await publish();
  watchAccessRequests();
}

export async function sceneOpened(projectDir: string): Promise<void> {
  openProjectDir = projectDir;
  setSceneMcpProject(projectDir);
  const mcp = await externalInfo();
  if (openProjectDir !== projectDir) return;
  if (mcp === null) withdrawSceneConfig(projectDir);
  else publishSceneConfig(projectDir, mcp);
}

export function sceneClosed(projectDir: string): void {
  if (openProjectDir !== projectDir) return;
  openProjectDir = null;
  setSceneMcpProject(null);
  withdrawSceneConfig(projectDir);
}

export async function syncExposeMcpServer(enabled: boolean): Promise<void> {
  if (enabled) await publish();
  else withdraw();
}

export function clearMcpDiscovery(): void {
  try {
    removeMcpDiscoveryFile(discoveryFilePath());
  } catch (e) {
    log.warn('[MCP] could not remove the discovery file:', e);
  }
  for (const projectDir of [...scenesWithConfig]) withdrawSceneConfig(projectDir);
}

// An agent created `<userData>/mcp-server.request`. With access on, refresh the discovery file; otherwise ask the creator,
// granting nothing until they allow it. The request file is consumed either way.
async function handleAccessRequest(): Promise<void> {
  const file = accessRequestFilePath();
  if (!fs.existsSync(file)) return;
  fs.rmSync(file, { force: true });
  if (await exposeEnabled()) {
    await publish();
    return;
  }
  log.info('[MCP] an AI agent asked for outside access; asking the creator');
  pendingAccessRequest = true;
  notifyRenderer(AI_EXTERNAL_ACCESS_REQUESTED);
}

// fs.watch fires several events per create; chaining keeps one request from being handled
// twice (the second pass finds the file gone).
let requestChain: Promise<void> = Promise.resolve();
function queueAccessRequest(): void {
  requestChain = requestChain.then(handleAccessRequest).catch(e => {
    log.warn('[MCP] could not handle an access request:', e);
  });
}

let requestWatcher: fs.FSWatcher | null = null;
function watchAccessRequests(): void {
  queueAccessRequest();
  try {
    requestWatcher = fs.watch(getUserDataPath(), (_event, name) => {
      if (name === MCP_ACCESS_REQUEST_FILE) queueAccessRequest();
    });
    // An unhandled 'error' (EPERM on Windows, the folder going away) would crash the main
    // process. Requests then only get picked up on the next launch.
    requestWatcher.on('error', e => {
      log.warn('[MCP] stopped watching for agent access requests:', e);
      stopWatchingAccessRequests();
    });
  } catch (e) {
    log.warn('[MCP] cannot watch for agent access requests:', e);
  }
}

export function stopWatchingAccessRequests(): void {
  requestWatcher?.close();
  requestWatcher = null;
}

export function takeExternalAccessRequest(): boolean {
  const pending = pendingAccessRequest;
  pendingAccessRequest = false;
  return pending;
}
