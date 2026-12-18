import { useState } from "react";
import { isPlaceholderThumbnail } from "@web-core/place-view";

import { sceneTravelHref, type WorldScene } from "@/data/lib/catalyst/places/world-scenes";

export function usePlaceScenes(
  world: string | null | undefined,
  scenes: readonly WorldScene[],
  image: string | null | undefined,
  entryHref?: string,
  playBase?: string,
) {
  const [sceneId, setSceneId] = useState<string>();
  // Until a scene is explicitly picked, Jump in uses the world's own entry.
  const picked = scenes.find((scene) => scene.entityId === sceneId);
  return {
    image: isPlaceholderThumbnail(image) ? undefined : image,
    jumpHref: picked && world ? sceneTravelHref(world, picked.base, playBase) : entryHref,
    scenePicker: {
      options: scenes.map((scene) => ({ value: scene.entityId, label: `${scene.title} (${scene.base})` })),
      value: picked?.entityId ?? scenes[0]?.entityId ?? "",
      onChange: setSceneId,
    },
  };
}
