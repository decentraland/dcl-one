import React from 'react';
import { tRich } from '../../../lib/i18n';
import { Warning } from '../Warning';
import { useGizmoAlignment } from '../../../hooks/editor/useGizmoAlignment';
import { useSelectedEntity } from '../../../hooks/sdk/useSelectedEntity';
import { ROOT } from '../../../lib/sdk/tree';
import { withSdk } from '../../../hoc/withSdk';
import { useComponentValue } from '../../../hooks/sdk/useComponentValue';
import { GizmoType } from '../../../lib/utils/gizmo';

const RotationGizmoLocalAlignmentDisabled: React.FC = withSdk(({ sdk }) => {
  const selectedEntity = useSelectedEntity();
  const [selection] = useComponentValue(selectedEntity || ROOT, sdk.components.Selection);
  const { isGizmoWorldAlignmentDisabled } = useGizmoAlignment();
  if (selectedEntity && selection.gizmo === GizmoType.ROTATION && isGizmoWorldAlignmentDisabled) {
    return (
      <Warning
        title={
          <span>
            {tRich(
              "The <b>rotation gizmo</b> can't be aligned to the entity when it's not scaled proportionally",
              { b: text => <b>{text}</b> },
            )}
          </span>
        }
      />
    );
  } else {
    return null;
  }
});

export default React.memo(RotationGizmoLocalAlignmentDisabled);
