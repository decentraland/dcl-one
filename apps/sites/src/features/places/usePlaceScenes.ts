import { useState } from "react";

import { sceneTravelHref, type WorldScene } from "@/data/lib/catalyst/places/world-scenes";

export type PlaceScenesOptions = {
  /** The world's name; a Genesis City place has none. */
  world: string | null | undefined;
  scenes: readonly WorldScene[];
  /** Where Jump In goes until a scene is picked: the place's own travel link. */
  entryHref?: string;
  /** The Play URL a picked scene's link is built on. */
  playBase?: string;
  worldEntryLabel?: string;
};

export function usePlaceScenes({ world, scenes, entryHref, playBase, worldEntryLabel = "World entry" }: PlaceScenesOptions) {
  const worldKey = world?.toLowerCase();
  const [selection, setSelection] = useState<{ world: string; sceneId: string }>();
  const picked = selection && selection.world === worldKey
    ? scenes.find((scene) => scene.entityId === selection.sceneId)
    : undefined;
  const options = scenes.map((scene) => ({ value: scene.entityId, label: `${scene.title} (${scene.base})` }));

  // A world can have a default entry without a position, or outside the listed scenes.
  let entry: WorldScene | undefined = scenes[0];
  if (world && entryHref && scenes.length > 1) {
    const position = new URL(entryHref, "https://localhost").searchParams.get("position");
    entry = scenes.find((scene) => scene.base === position);
    if (!entry) options.unshift({ value: "", label: worldEntryLabel });
  }

  return {
    jumpHref: picked && world ? sceneTravelHref(world, picked.base, playBase) : entryHref,
    scenePicker: {
      options,
      value: picked?.entityId ?? entry?.entityId ?? "",
      onChange: (sceneId: string) => setSelection(worldKey && sceneId ? { world: worldKey, sceneId } : undefined),
    },
  };
}
