import type {
  AiAttachmentMeta,
  AiPart,
  AiPromptData,
  AiProvider,
  AiProviderInfo,
  AiAssetMention,
  AiPendingRecording,
  AiRecorderState,
} from '/shared/types/ai';

export type AiRating = 'up' | 'down';

export type { AiPart, AiPromptData };

export interface AiMessage {
  id: string;
  role: 'user' | 'assistant';
  parts: AiPart[];
  done: boolean;
  error?: string;
  mutations?: number;
  reverted?: boolean;
  cancelled?: boolean;
  recordId?: string;
  rating?: AiRating;
  attachments?: AiAttachmentMeta[];
}

export interface AiSessionMeta {
  id: string;
  title: string;
  updatedAt: number;
  shareExcluded?: boolean;
}

export type DraftPromptMode = 'append' | 'replace';

export interface AiState {
  providers: AiProviderInfo[];
  provider: AiProvider;
  providerPinned: boolean;
  model: string;
  messages: AiMessage[];
  busy: boolean;
  detecting: boolean;
  billingDismissed: boolean;
  sessions: AiSessionMeta[];
  currentSessionId: string;
  selection: { id: number; name: string }[];
  assetMentions: AiAssetMention[];
  recording: AiPendingRecording | null;
  recorder: AiRecorderState;
  chatVisible: boolean;
  draftPrompt: { text: string; nonce: number; mode: DraftPromptMode; send?: boolean } | null;
  draftNonce: number;
}
