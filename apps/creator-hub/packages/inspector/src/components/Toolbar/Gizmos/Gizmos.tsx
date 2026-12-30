import React, { useCallback, useEffect, useState } from 'react';
import { BsCaretDown } from 'react-icons/bs';
import { BiCheckbox, BiCheckboxChecked } from 'react-icons/bi';
import { t } from '../../../lib/i18n';
import { cx } from '../../../lib/utils/cx';

import { withSdk } from '../../../hoc/withSdk';
import { useComponentValue } from '../../../hooks/sdk/useComponentValue';
import { useSelectedEntity } from '../../../hooks/sdk/useSelectedEntity';
import { useOutsideClick } from '../../../hooks/useOutsideClick';
import { useSnapToggle } from '../../../hooks/editor/useSnap';
import { useGizmoAlignment } from '../../../hooks/editor/useGizmoAlignment';
import { useToolGizmo } from '../../../hooks/editor/useToolGizmo';
import { ROOT } from '../../../lib/sdk/tree';
import { GizmoType } from '../../../lib/utils/gizmo';
import { ToolbarButton } from '../ToolbarButton';
import { Snap } from './Snap';

import './Gizmos.css';

export const Gizmos = withSdk(({ sdk }) => {
  const [showPanel, setShowPanel] = useState(false);
  const { isEnabled, toggle } = useSnapToggle();

  const handleClosePanel = useCallback(() => setShowPanel(false), []);
  const handleTogglePanel = useCallback(() => setShowPanel(!showPanel), [showPanel]);

  const entity = useSelectedEntity();

  const spawnPointManager = sdk.renderer.spawnPoints;
  const [isSpawnAreaSelected, setIsSpawnAreaSelected] = useState(
    () => spawnPointManager.getSelectedIndex() !== null,
  );

  useEffect(() => {
    const unsubscribe = spawnPointManager.onSelectionChange(({ index }) => {
      setIsSpawnAreaSelected(index !== null);
    });
    return () => unsubscribe();
  }, [spawnPointManager]);

  const [selection, setSelection] = useComponentValue(entity || ROOT, sdk.components.Selection);

  const { canArrange, isToolBusy, start } = useToolGizmo();
  const activeGizmo = isToolBusy ? null : selection?.gizmo;
  const chooseGizmo = (gizmo: GizmoType) => {
    if (isToolBusy) start(gizmo);
    else setSelection({ gizmo: activeGizmo === gizmo ? GizmoType.FREE : gizmo });
  };

  const { isGizmoWorldAligned, setGizmoWorldAligned } = useGizmoAlignment();

  const disableGizmos = (!entity && !canArrange) || isSpawnAreaSelected;

  const SnapToggleIcon = isEnabled ? BiCheckboxChecked : BiCheckbox;
  const WorldAlignmentIcon = isGizmoWorldAligned ? BiCheckboxChecked : BiCheckbox;

  const ref = useOutsideClick(handleClosePanel);

  useEffect(() => {
    setShowPanel(false);
  }, [selection]);

  return (
    <div
      className="Gizmos"
      ref={ref}
    >
      <ToolbarButton
        className={cx('gizmo free', {
          active: activeGizmo === GizmoType.FREE && !isSpawnAreaSelected,
        })}
        disabled={disableGizmos}
        onClick={() => chooseGizmo(GizmoType.FREE)}
        title={t('Free movement tool')}
      />
      <ToolbarButton
        className={cx('gizmo position', {
          active: activeGizmo === GizmoType.POSITION || isSpawnAreaSelected,
        })}
        disabled={disableGizmos}
        onClick={() => chooseGizmo(GizmoType.POSITION)}
        title={t('Translation tool')}
      />
      <ToolbarButton
        className={cx('gizmo rotation', {
          active: activeGizmo === GizmoType.ROTATION && !isSpawnAreaSelected,
        })}
        disabled={disableGizmos}
        onClick={() => chooseGizmo(GizmoType.ROTATION)}
        title={t('Rotation tool')}
      />
      <ToolbarButton
        className={cx('gizmo scale', {
          active: activeGizmo === GizmoType.SCALE && !isSpawnAreaSelected,
        })}
        disabled={disableGizmos}
        onClick={() => chooseGizmo(GizmoType.SCALE)}
        title={t('Scaling tool')}
      />
      <BsCaretDown
        className="open-panel"
        onClick={handleTogglePanel}
      />
      <div className={cx('panel', { visible: showPanel })}>
        <div className="title">
          <label>{t('Snap')}</label>
          <SnapToggleIcon
            className="icon"
            onClick={toggle}
          />
        </div>
        <div className="snaps">
          <Snap gizmo={GizmoType.POSITION} />
          <Snap gizmo={GizmoType.ROTATION} />
          <Snap gizmo={GizmoType.SCALE} />
        </div>
        <div className="title">
          <label>{t('Align to world')}</label>
          <WorldAlignmentIcon
            className="icon"
            onClick={() => setGizmoWorldAligned(!isGizmoWorldAligned)}
          />
        </div>
      </div>
    </div>
  );
});

export default React.memo(Gizmos);
