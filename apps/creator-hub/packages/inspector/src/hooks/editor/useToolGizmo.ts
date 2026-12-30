import { useCallback } from 'react';

import { ROOT } from '../../lib/sdk/tree';
import { useActiveTool } from '../../lib/tools/active';
import type { GizmoType } from '../../lib/utils/gizmo';
import { useSdk } from '../sdk/useSdk';

/** The gizmo buttons while an editor tool is open that can hand the viewport back to them. */
export function useToolGizmo() {
  const sdk = useSdk();
  const active = useActiveTool();
  const arrange = active?.tool.arrange;

  /** Use a gizmo for whatever is selected next. */
  const remember = useCallback(
    (gizmo: GizmoType) => {
      if (!sdk) return;
      const { Selection } = sdk.components;
      sdk.operations.setPreferredGizmo(gizmo);
      // With the scene root selected, the next entity takes its gizmo.
      if (Selection.has(ROOT)) sdk.operations.updateValue(Selection, ROOT, { gizmo });
    },
    [sdk],
  );

  return {
    /** A gizmo can be picked with nothing selected. */
    canArrange: !!arrange,
    /** The tool has the viewport, so no gizmo is in use. */
    isToolBusy: !!arrange && !arrange.active(active!.state),
    remember,
    /** Take the viewport back from the tool, with a gizmo. */
    start(gizmo: GizmoType) {
      remember(gizmo);
      void active?.perform(arrange?.start);
    },
  };
}
