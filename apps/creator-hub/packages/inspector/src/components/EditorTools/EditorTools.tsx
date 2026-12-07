import React, { useCallback, useEffect, useMemo } from 'react';

import '../../lib/tools/builtin';
import { withSdk } from '../../hoc/withSdk';
import { ESCAPE, useHotkey } from '../../hooks/useHotkey';
import { useAppSelector } from '../../redux/hooks';
import { getFeatureFlags } from '../../redux/feature-flags';
import { getEditorTools } from '../../lib/tools/registry';
import { activateTool, deactivateTool, useActiveTool } from '../../lib/tools/active';
import type { EditorTool } from '../../lib/tools/types';
import { cx } from '../../lib/utils/cx';
import { ToolbarButton } from '../Toolbar/ToolbarButton';
import { ToolButton, ToolGroup } from '../Toolbar/ToolButton';

function useAvailableTools(): EditorTool[] {
  const flags = useAppSelector(getFeatureFlags);
  return useMemo(
    () => getEditorTools().filter(tool => !tool.featureFlag || flags[tool.featureFlag]),
    [flags],
  );
}

type ButtonsProps = { variant: 'babylon' | 'bevy' };

/**
 * One toolbar button per editor tool the creator may use. Pressing the active one leaves
 * it. Also leaves the tool on Esc, when the viewport changes and when the toolbar goes.
 */
export const EditorToolButtons = withSdk<ButtonsProps>(({ sdk, variant }) => {
  const tools = useAvailableTools();
  const active = useActiveTool();
  const activeId = active?.tool.manifest.id;

  useEffect(() => deactivateTool, [sdk.renderer]);
  useEffect(() => {
    if (activeId && !tools.some(tool => tool.manifest.id === activeId)) deactivateTool();
  }, [tools, activeId]);
  useHotkey([ESCAPE], () => deactivateTool(), undefined, { enabled: !!activeId });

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

/** The active tool's panel, or nothing. */
export const EditorToolPanel: React.FC = () => {
  const active = useActiveTool();
  if (!active) return null;
  const { Panel } = active.tool;
  return (
    <Panel
      state={active.state}
      perform={active.perform}
    />
  );
};
