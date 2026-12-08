import { ipcRenderer, webUtils, type IpcRendererEvent } from 'electron';

import {
  AI_ASK_EXPIRED,
  AI_ASK_REQUEST,
  AI_CLI_LOGIN_EVENTS,
  AI_EXTERNAL_ACCESS_CHANGED,
  AI_EXTERNAL_ACCESS_REQUESTED,
  AI_MIRROR_STATE,
  AI_REMOTE_COMMAND,
  AI_SCENE_OP_REQUEST,
  AI_SCREENSHOT_REQUEST,
  AI_STREAM_EVENT,
  AI_WINDOW_STATE,
  type AiAskExpired,
  type AiAskRequest,
  type AiCliLoginEvent,
  type AiCliState,
  type AiRevertResult,
  type AiSceneOpRequest,
  type AiScreenshotRequest,
  type AiWindowState,
} from '/shared/types/ipc';
import type {
  AiEvent,
  AiMirrorState,
  AiProvider,
  AiProviderInfo,
  AiRemoteCommand,
  AiSendParams,
} from '/shared/types/ai';

import { invoke } from '../services/ipc';

export type {
  AiEvent,
  AiProviderInfo,
  AiSendParams,
  AiScreenshotRequest,
  AiSceneOpRequest,
  AiAskRequest,
};
export type { AiMirrorState, AiRemoteCommand, AiWindowState };
export type { AiCliLoginEvent, AiCliState };

export async function detectProviders(apiKeyFromEnv?: boolean): Promise<AiProviderInfo[]> {
  return invoke('ai.detectProviders', apiKeyFromEnv);
}

// Resolves a dropped or picked File to its disk path: Electron 32+ hides File.path from the renderer, so webUtils runs
// here. Returns '' for a File with no path (e.g. a pasted image), which callers read as a data URL.
export function getPathForFile(file: File): string {
  try {
    return webUtils.getPathForFile(file);
  } catch {
    return '';
  }
}

export async function send(path: string, params: AiSendParams): Promise<{ turnId: string }> {
  return invoke('ai.send', path, params);
}

export async function stop(): Promise<void> {
  return invoke('ai.stop');
}

export async function reset(path?: string): Promise<void> {
  return invoke('ai.reset', path);
}

export async function deleteSession(path: string, sessionId: string): Promise<void> {
  return invoke('ai.deleteSession', path, sessionId);
}

export async function isBusy(): Promise<boolean> {
  return invoke('ai.isBusy');
}

export async function revertTurn(count: number): Promise<AiRevertResult> {
  return invoke('ai.revertTurn', count);
}

export async function getMcpServerInfo(): Promise<{ url: string; token: string } | null> {
  return invoke('ai.getMcpServerInfo');
}

export async function sceneOpened(path: string): Promise<void> {
  return invoke('ai.sceneOpened', path);
}

export async function sceneClosed(path: string): Promise<void> {
  return invoke('ai.sceneClosed', path);
}

export function onExternalAccessChanged(cb: () => void): { cleanup: () => void } {
  const handler = () => cb();
  ipcRenderer.on(AI_EXTERNAL_ACCESS_CHANGED, handler);
  return { cleanup: () => ipcRenderer.off(AI_EXTERNAL_ACCESS_CHANGED, handler) };
}

export function onExternalAccessRequested(cb: () => void): { cleanup: () => void } {
  const handler = () => cb();
  ipcRenderer.on(AI_EXTERNAL_ACCESS_REQUESTED, handler);
  return { cleanup: () => ipcRenderer.off(AI_EXTERNAL_ACCESS_REQUESTED, handler) };
}

export async function takeExternalAccessRequest(): Promise<boolean> {
  return invoke('ai.takeExternalAccessRequest');
}

export async function signInCli(
  provider: AiProvider,
  onEvent: (event: AiCliLoginEvent) => void,
): Promise<void> {
  const handler = (_: IpcRendererEvent, event: AiCliLoginEvent) => onEvent(event);
  ipcRenderer.on(AI_CLI_LOGIN_EVENTS, handler);
  try {
    await invoke('ai.signInCli', provider);
  } finally {
    ipcRenderer.off(AI_CLI_LOGIN_EVENTS, handler);
  }
}

export async function submitSignInCode(code: string): Promise<void> {
  return invoke('ai.submitSignInCode', code);
}

export async function cancelSignInCli(): Promise<void> {
  return invoke('ai.cancelSignInCli');
}

export async function signOutCli(provider: AiProvider): Promise<void> {
  return invoke('ai.signOutCli', provider);
}

export async function getCliState(): Promise<AiCliState> {
  return invoke('ai.getCliState');
}

export function subscribeAiStream(cb: (event: AiEvent) => void): { cleanup: () => void } {
  const handler = (_: IpcRendererEvent, event: AiEvent) => cb(event);
  ipcRenderer.on(AI_STREAM_EVENT, handler);
  return { cleanup: () => ipcRenderer.off(AI_STREAM_EVENT, handler) };
}

export function onScreenshotRequest(cb: (req: AiScreenshotRequest) => void): {
  cleanup: () => void;
} {
  const handler = (_: IpcRendererEvent, req: AiScreenshotRequest) => cb(req);
  ipcRenderer.on(AI_SCREENSHOT_REQUEST, handler);
  return { cleanup: () => ipcRenderer.off(AI_SCREENSHOT_REQUEST, handler) };
}

export function screenshotResult(id: string, dataUrl: string | null): void {
  void invoke('ai.screenshotResult', id, dataUrl);
}

export function onAskRequest(cb: (req: AiAskRequest) => void): { cleanup: () => void } {
  const handler = (_: IpcRendererEvent, req: AiAskRequest) => cb(req);
  ipcRenderer.on(AI_ASK_REQUEST, handler);
  return { cleanup: () => ipcRenderer.off(AI_ASK_REQUEST, handler) };
}

export function onAskExpired(cb: (expired: AiAskExpired) => void): { cleanup: () => void } {
  const handler = (_: IpcRendererEvent, expired: AiAskExpired) => cb(expired);
  ipcRenderer.on(AI_ASK_EXPIRED, handler);
  return { cleanup: () => ipcRenderer.off(AI_ASK_EXPIRED, handler) };
}

export function answerPrompt(id: string, answer: string | null): void {
  void invoke('ai.askResult', id, answer);
}

export async function captureViewport(rect: {
  x: number;
  y: number;
  width: number;
  height: number;
}): Promise<string | null> {
  return invoke('ai.captureViewport', rect);
}

export function onSceneOpRequest(cb: (req: AiSceneOpRequest) => void): { cleanup: () => void } {
  const handler = (_: IpcRendererEvent, req: AiSceneOpRequest) => cb(req);
  ipcRenderer.on(AI_SCENE_OP_REQUEST, handler);
  return { cleanup: () => ipcRenderer.off(AI_SCENE_OP_REQUEST, handler) };
}

export function sceneOpResult(id: string, ok: boolean, payload: unknown): void {
  void invoke('ai.sceneOpResult', id, ok, payload);
}

export async function openAiWindow(locale?: string): Promise<void> {
  return invoke('ai.openWindow', locale);
}

export async function closeAiWindow(): Promise<void> {
  return invoke('ai.closeWindow');
}

export async function isAiWindowOpen(): Promise<boolean> {
  return invoke('ai.isWindowOpen');
}

export function pushAiMirrorState(state: AiMirrorState): void {
  void invoke('ai.mirrorPush', state);
}

export function onAiMirrorState(cb: (state: AiMirrorState) => void): { cleanup: () => void } {
  const handler = (_: IpcRendererEvent, state: AiMirrorState) => cb(state);
  ipcRenderer.on(AI_MIRROR_STATE, handler);
  return { cleanup: () => ipcRenderer.off(AI_MIRROR_STATE, handler) };
}

export function sendAiRemoteCommand(command: AiRemoteCommand): void {
  void invoke('ai.remoteCommand', command);
}

export function onAiRemoteCommand(cb: (command: AiRemoteCommand) => void): { cleanup: () => void } {
  const handler = (_: IpcRendererEvent, command: AiRemoteCommand) => cb(command);
  ipcRenderer.on(AI_REMOTE_COMMAND, handler);
  return { cleanup: () => ipcRenderer.off(AI_REMOTE_COMMAND, handler) };
}

export function onAiWindowState(cb: (state: AiWindowState) => void): { cleanup: () => void } {
  const handler = (_: IpcRendererEvent, state: AiWindowState) => cb(state);
  ipcRenderer.on(AI_WINDOW_STATE, handler);
  return { cleanup: () => ipcRenderer.off(AI_WINDOW_STATE, handler) };
}
