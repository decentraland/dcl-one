import React, { useCallback, useEffect, useMemo } from 'react';

import '../../lib/tools/builtin';
import { withSdk } from '../../hoc/withSdk';
import { ESCAPE, useHotkey } from '../../hooks/useHotkey';
import { useSelectedEntity } from '../../hooks/sdk/useSelectedEntity';
import { getConfig } from '../../lib/logic/config';
import { getEnabledEditorTools } from '../../lib/tools/registry';
import { connectToolGrounds } from '../../lib/tools/ground';
import { activateTool, deactivateTool, getActiveTool, useActiveTool } from '../../lib/tools/active';
import type { EditorTool } from '../../lib/tools/types';
import { cx } from '../../lib/utils/cx';
import { useAppSelector } from '../../redux/hooks';
import { getSceneRunIntent } from '../../redux/ui';
import { useBlueprintTabs } from '../Blueprints';
import { ToolbarButton } from '../Toolbar/ToolbarButton';
import { ToolButton, ToolGroup } from '../Toolbar/ToolButton';

/** The host fixes the experimental tools for the editor's lifetime (a change reloads it). */
export function useEditorTools(): EditorTool[] {
  const isDocument = !!useBlueprintTabs()?.document;
  return useMemo(
    () =>
      getEnabledEditorTools(getConfig().experimentalTools).filter(
        tool => !isDocument || tool.worksInBlueprints,
      ),
    [isDocument],
  );
}

type ButtonsProps = { variant: 'babylon' | 'bevy' };

/**
 * One toolbar button per editor tool the creator may use. Pressing the active one leaves
 * it. Also leaves the tool on Esc, when the viewport changes, when the toolbar goes and
 * when the creator selects an entity (in the scene tree, say) while the tool has the
 * viewport, so that entity's inspector shows.
 */
export const EditorToolButtons = withSdk<ButtonsProps>(({ sdk, variant }) => {
  const tools = useEditorTools();
  const active = useActiveTool();
  const activeId = active?.tool.manifest.id;

  useEffect(() => deactivateTool, [sdk.renderer]);
  // The tools' ground (a terrain) for drops and free drags, while the toolbar shows.
  useEffect(() => {
    try {
      return connectToolGrounds(sdk);
    } catch (e) {
      console.error('Could not read the editor tools’ ground', e);
    }
  }, [sdk]);
  useHotkey([ESCAPE], () => deactivateTool(), undefined, { enabled: !!activeId });

  // Starting a tool selects the scene root, so any other selection is the creator's.
  const selected = useSelectedEntity();
  useEffect(() => {
    const now = getActiveTool();
    if (!now || selected === null || selected === sdk.engine.RootEntity) return;
    if (!now.tool.arrange?.active(now.state)) deactivateTool();
  }, [selected, sdk.engine]);

  const toggle = useCallback(
    (tool: EditorTool) => {
      if (tool.manifest.id === activeId) {
        deactivateTool();
      } else {
        activateTool(tool, sdk).catch(e => console.error(`Could not start ${tool.label}`, e));
      }
    },
    [activeId, sdk],
  );

  if (tools.length === 0) return null;

  if (variant === 'bevy') {
    return (
      <ToolGroup>
        {tools.map(tool => (
          <ToolButton
            key={tool.manifest.id}
            label={tool.label}
            aria-pressed={tool.manifest.id === activeId}
            onClick={() => toggle(tool)}
          >
            <tool.icon size={20} />
          </ToolButton>
        ))}
      </ToolGroup>
    );
  }
  return (
    <>
      {tools.map(tool => (
        <ToolbarButton
          key={tool.manifest.id}
          className={cx('editor-tool', { active: tool.manifest.id === activeId })}
          title={tool.label}
          aria-pressed={tool.manifest.id === activeId}
          onClick={() => toggle(tool)}
        >
          <tool.icon />
        </ToolbarButton>
      ))}
    </>
  );
});

/** The active tool's side panel, or nothing (also for a tool that draws over the viewport). */
export const EditorToolPanel: React.FC = () => {
  const active = useActiveTool();
  const Panel = active?.tool.Overlay ? undefined : active?.tool.Panel;
  if (!active || !Panel) return null;
  return (
    <Panel
      state={active.state}
      perform={active.perform}
    />
  );
};

/**
 * The active tool's controls over the viewport, or nothing. They hide while the scene runs,
 * as the tool's overlays in the viewport do.
 */
export const EditorToolOverlay: React.FC = () => {
  const active = useActiveTool();
  const running = useAppSelector(getSceneRunIntent);
  if (!active?.tool.Overlay || running) return null;
  const { Overlay } = active.tool;
  return (
    <Overlay
      state={active.state}
      perform={active.perform}
    />
  );
};
