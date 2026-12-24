/**
 * The blueprint on screen, for the host's Play and Publish: `components/Blueprints` knows whether it is
 * saved and asks the creator, and the scene RPC server relays the host's questions to it.
 */
type UnsavedBlueprint = {
  /** Whether there is one, in place of the scene. */
  isShown: () => boolean;
  isUnsaved: () => boolean;
  /** Whether to go on, with it saved or not. False when the creator cancels or saving fails. */
  ask: () => Promise<boolean>;
};

let current: UnsavedBlueprint | null = null;

/** Returns what takes it back. */
export function setUnsavedBlueprint(next: UnsavedBlueprint): () => void {
  current = next;
  return () => {
    if (current === next) current = null;
  };
}

export const isBlueprintShown = () => current?.isShown() ?? false;

export const hasUnsavedBlueprint = () => current?.isUnsaved() ?? false;

export const askToSaveBlueprint = async () => (await current?.ask()) ?? true;
