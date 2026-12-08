import type { RecordingResult, RecordingToolsStatus } from './recording';

export type AiProvider = 'claude' | 'codex' | 'cursor' | 'gemini';

// A selectable backend. `available` is false when its CLI is missing (or, best-effort, not logged in); the UI disables it and shows `reason`.
export interface AiProviderInfo {
  id: AiProvider;
  label: string;
  available: boolean;
  models: string[];
  defaultModel: string;
  reason?: string;
  version?: string;
  managedSignIn: boolean;
  desktopInstalled?: boolean;
  needsLogin?: boolean;
}

// Newest Claude models (e.g. Fable) need a minimum CLI version, or the API rejects them with `claude_code_version_too_old`. Bump as newer models raise it.
export const MIN_CLAUDE_CLI_VERSION = '2.1.251';

type CliCommands = {
  install: string;
  installWindows?: string;
  signin: string;
  relogin: string[];
  apiKeyEnv: string;
  guideUrl: string;
  guideAnchors?: { windows: string; unix: string };
};

export const AI_CLI_COMMANDS: Record<AiProvider, CliCommands> = {
  claude: {
    install: 'curl -fsSL https://claude.ai/install.sh | bash',
    installWindows: 'winget install Anthropic.ClaudeCode',
    signin: 'claude auth login',
    relogin: ['claude auth logout', 'claude auth login'],
    apiKeyEnv: 'ANTHROPIC_API_KEY',
    guideUrl: 'https://code.claude.com/docs/en/terminal-guide',
    guideAnchors: { windows: '#windows', unix: '#macos-and-linux' },
  },
  codex: {
    install: 'curl -fsSL https://chatgpt.com/codex/install.sh | sh',
    installWindows:
      'powershell -ExecutionPolicy ByPass -c "irm https://chatgpt.com/codex/install.ps1 | iex"',
    signin: 'codex login',
    relogin: ['codex logout', 'codex login'],
    apiKeyEnv: 'OPENAI_API_KEY',
    guideUrl: 'https://developers.openai.com/codex/cli',
  },
  cursor: {
    install: 'curl https://cursor.com/install -fsS | bash',
    installWindows:
      'powershell -ExecutionPolicy ByPass -c "irm \'https://cursor.com/install?win32=true\' | iex"',
    signin: 'cursor-agent login',
    relogin: ['cursor-agent logout', 'cursor-agent login'],
    apiKeyEnv: 'CURSOR_API_KEY',
    guideUrl: 'https://cursor.com/docs/cli/installation',
  },
  gemini: {
    install: 'npm install -g @google/gemini-cli',
    signin: 'gemini',
    relogin: ['gemini', '/auth logout', '/auth login'],
    apiKeyEnv: 'GEMINI_API_KEY',
    guideUrl: 'https://www.geminicli.com/docs/get-started/installation',
  },
};

export function apiKeyAlternative(provider: AiProvider): string {
  return `set \`${AI_CLI_COMMANDS[provider].apiKeyEnv}\` and turn on "Bill this to an API key instead" in Settings → AI`;
}

export function cliSetup(
  provider: AiProvider,
  windows: boolean,
): { install: string; signin: string; relogin: string[]; apiKeyEnv: string; guideUrl: string } {
  const cmds = AI_CLI_COMMANDS[provider];
  const anchor = cmds.guideAnchors?.[windows ? 'windows' : 'unix'] ?? '';
  return {
    install: (windows ? cmds.installWindows : undefined) ?? cmds.install,
    signin: cmds.signin,
    relogin: cmds.relogin,
    apiKeyEnv: cmds.apiKeyEnv,
    guideUrl: cmds.guideUrl + anchor,
  };
}

export function isCliVersionOutdated(version: string | undefined, min: string): boolean {
  if (version === undefined) return false;
  const parse = (v: string): number[] | null => {
    const m = v.match(/(\d+)\.(\d+)\.(\d+)/);
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
  };
  const a = parse(version);
  const b = parse(min);
  if (a === null || b === null) return false;
  for (let i = 0; i < 3; i++) {
    if (a[i] < b[i]) return true;
    if (a[i] > b[i]) return false;
  }
  return false;
}

// A file attached to a prompt. `path` (real absolute path, handed to the CLI as-is) for dropped or picked files; `dataUrl` for pasted ones, which main writes to a temp file. Exactly one is set; `kind` drives the UI and codex's image-only -i flag.
export type AiAttachmentKind = 'image' | 'model' | 'audio' | 'file';

export interface AiAttachment {
  name: string;
  kind: AiAttachmentKind;
  mimeType?: string;
  path?: string;
  dataUrl?: string;
}

export interface AiAttachmentMeta {
  name: string;
  kind: AiAttachmentKind;
}

// A single user turn. `text` is what the user typed; `context` is editor state prepended to the prompt but not shown in the chat bubble. Main resumes the provider session until `ai.reset`.
export interface AiSendParams {
  provider: AiProvider;
  model?: string;
  text: string;
  context?: string;
  attachments?: AiAttachment[];
  // When true, keep the API key in the environment (bill by API key) instead of forcing subscription billing.
  apiKeyFromEnv?: boolean;
  // The local session this turn belongs to. Main keys the provider resume id by (projectDir, sessionId).
  sessionId?: string;
  // Present only when the user opted in to sharing and the conversation is not excluded.
  share?: AiShareRequest;
}

export interface AiShareRequest {
  wallet: string;
  turnIndex: number;
  selectedEntityCount: number;
  mentionedAssetCount: number;
}

// Streamed over AI_STREAM_EVENT while a turn runs. `turnId` ties events to their `ai.send`; `tool` marks a file or command; `done` ends the turn.
export type AiEvent =
  | { kind: 'started'; turnId: string }
  | { kind: 'text'; turnId: string; text: string }
  | { kind: 'tool'; turnId: string; tool: string; detail: string }
  | { kind: 'image'; turnId: string; dataUrl: string }
  | { kind: 'error'; turnId: string; message: string }
  // `mutations` counts the undo entries the turn applied; `cancelled` means the user stopped it; `recordId` is set when queued for AI sharing.
  | {
      kind: 'done';
      turnId: string;
      ok: boolean;
      mutations?: number;
      cancelled?: boolean;
      recordId?: string;
    };

export interface AiPromptData {
  id: string;
  question: string;
  options: { label: string; description?: string }[];
  multiSelect: boolean;
  allowOther: boolean;
  answer?: string;
  dismissed?: boolean;
}

export type AiPart =
  | { kind: 'text'; text: string }
  | { kind: 'tool'; tool: string; detail: string }
  | { kind: 'image'; dataUrl: string }
  | { kind: 'prompt'; prompt: AiPromptData };

export interface AiMirrorMessage {
  id: string;
  role: 'user' | 'assistant';
  parts: AiPart[];
  done: boolean;
  error?: string;
  mutations?: number;
  cancelled?: boolean;
  reverted?: boolean;
  recordId?: string;
  rating?: 'up' | 'down';
  attachments?: AiAttachmentMeta[];
}

// A local asset mentioned for the next prompt: a scene file (scene-relative path) or a built-in avatar animation, which has no file.
export type AiAssetMention = { path: string } | { builtInEmote: string };

export function assetMentionKey(mention: AiAssetMention): string {
  return 'path' in mention ? `path:${mention.path}` : `emote:${mention.builtInEmote}`;
}

export type AiRecordingSession = Pick<
  RecordingResult,
  'dir' | 'durationMs' | 'actionCount' | 'context' | 'transcriptionError'
>;

/** Every recording since the last message, as one attachment: sessions oldest first, lengths and action counts summed. */
export type AiPendingRecording = {
  sessions: AiRecordingSession[];
  durationMs: number;
  actionCount: number;
  transcriptionError?: string;
};

// What the Record button shows: the editor window runs the recorder and the assistant panels render from here.
export type RecorderStatus = 'idle' | 'starting' | 'recording' | 'stopping';
export interface AiRecorderState {
  status: RecorderStatus;
  startedAt: number | null;
  micLabel: string;
  actionCount: number;
  stoppedAt: number | null;
  tools: RecordingToolsStatus | null;
  /** How the transcribed recording was ended (Stop or Send); null while none is being transcribed. */
  endedWith: 'stop' | 'send' | null;
}

export interface AiMirrorState {
  providers: AiProviderInfo[];
  provider: AiProvider;
  model: string;
  messages: AiMirrorMessage[];
  busy: boolean;
  detecting: boolean;
  selection: { id: number; name: string }[];
  assetMentions: AiAssetMention[];
  recording: AiPendingRecording | null;
  recorder?: AiRecorderState;
  draftPrompt?: { text: string; nonce: number; mode: 'append' | 'replace'; send?: boolean } | null;
  billingDismissed: boolean;
  sessions: { id: string; title: string; updatedAt: number }[];
  currentSessionId: string;
  projectTitle?: string;
  // Opt-in conversation sharing as the chat shows it, computed by the main window, which holds the settings and sign-in.
  sharing?: AiSharingView;
}

// What the chat shows about conversation sharing.
// - hidden: the feature is off (flag), or the user said no — nothing is shown.
// - ask: show the consent card. signin: the user would be asked, but is signed out.
// - on: the user said yes; the chat shows a "Sharing" chip.
export interface AiSharingView {
  status: 'hidden' | 'ask' | 'signin' | 'on';
  conversationExcluded: boolean;
  // Turning sharing off here also erases the conversation's shared replies, so the chat asks first.
  conversationHasShared?: boolean;
}

// A user action in the detached window, forwarded to the main window to run against the single store. `sync` asks it to push state.
export type AiRemoteCommand =
  | { type: 'send'; text: string; attachments?: AiAttachment[] }
  | { type: 'stop' }
  | { type: 'newChat' }
  | { type: 'setProvider'; provider: AiProvider }
  | { type: 'revertTurn'; id: string; count: number }
  | { type: 'answerPrompt'; id: string; answer: string }
  | { type: 'fetchProviders' }
  | { type: 'dismissBilling' }
  | { type: 'switchSession'; id: string }
  | { type: 'deleteSession'; id: string }
  | { type: 'clearSelection' }
  | { type: 'removeAssetMention'; mention: AiAssetMention }
  | { type: 'removeRecording' }
  | { type: 'toggleRecording' }
  | { type: 'cancelRecording' }
  | { type: 'sendRecording' }
  | { type: 'consumeDraftPrompt' }
  | { type: 'closeAssistant' }
  | { type: 'shareDecision'; granted: boolean }
  | { type: 'shareNotNow' }
  | { type: 'setConversationShared'; shared: boolean }
  | { type: 'rateTurn'; id: string; rating: 'up' | 'down' | null }
  | { type: 'sync' };
