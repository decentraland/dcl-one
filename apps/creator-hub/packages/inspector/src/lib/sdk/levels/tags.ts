import type { IEngine } from '@dcl/ecs';
import { Tags as TagsEngine } from '@dcl/ecs';

import type { Level } from './level';

/** Adds the tags of what is in the levels to the ones that the scene offers for its entities. */
export function addSceneTags(engine: IEngine, levels: Iterable<Pick<Level, 'parts'>>): void {
  const Tags = engine.getComponent(TagsEngine.componentName) as typeof TagsEngine;
  const own = Tags.getOrNull(engine.RootEntity)?.tags ?? [];
  const added = new Set<string>();
  for (const { parts } of levels) {
    for (const { values } of parts.values()) {
      const value = values.get(TagsEngine.componentName) as { tags?: string[] } | undefined;
      for (const tag of value?.tags ?? []) if (!own.includes(tag)) added.add(tag);
    }
  }
  if (added.size) Tags.createOrReplace(engine.RootEntity, { tags: [...own, ...added] });
}
