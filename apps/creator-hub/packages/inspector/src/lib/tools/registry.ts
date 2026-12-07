import type { EditorTool } from './types';
import { validateManifest } from './manifest';

const registry = new Map<string, EditorTool>();

/**
 * Register a built-in editor tool. Fails closed like `registerRenderer`: a different tool
 * under a taken id throws, the same object again (HMR) is a no-op, and a manifest with
 * problems throws.
 */
export function registerEditorTool(tool: EditorTool): void {
  const problems = validateManifest(tool.manifest);
  if (problems.length > 0) {
    throw new Error(`registerEditorTool: ${problems.join('; ')}`);
  }
  const existing = registry.get(tool.manifest.id);
  if (existing && existing !== tool) {
    throw new Error(
      `registerEditorTool: a different tool is already registered as "${tool.manifest.id}"`,
    );
  }
  registry.set(tool.manifest.id, tool);
}

export function getEditorTools(): EditorTool[] {
  return [...registry.values()];
}

export function getEditorTool(id: string): EditorTool | undefined {
  return registry.get(id);
}

/** Test-only: forget every registration. */
export function clearEditorToolsForTests(): void {
  registry.clear();
}
