/**
 * The level on screen, for the host's Play and Publish: `components/Levels` knows whether it is
 * saved and asks the creator, and the scene RPC server relays the host's questions to it.
 */
type UnsavedLevel = {
  /** Whether there is one, in place of the scene. */
  isShown: () => boolean;
  isUnsaved: () => boolean;
  /** Whether to go on, with it saved or not. False when the creator cancels or saving fails. */
  ask: () => Promise<boolean>;
};

let current: UnsavedLevel | null = null;

/** Returns what takes it back. */
export function setUnsavedLevel(next: UnsavedLevel): () => void {
  current = next;
  return () => {
    if (current === next) current = null;
  };
}

export const isLevelShown = () => current?.isShown() ?? false;

export const hasUnsavedLevel = () => current?.isUnsaved() ?? false;

export const askToSaveLevel = async () => (await current?.ask()) ?? true;
