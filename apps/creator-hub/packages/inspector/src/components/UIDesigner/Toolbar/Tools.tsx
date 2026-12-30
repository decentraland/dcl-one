import React, { useCallback, useState } from 'react';
import { BsCaretDown } from 'react-icons/bs';
import { BiCheckbox, BiCheckboxChecked } from 'react-icons/bi';
import { t } from '../../../lib/i18n';
import { cx } from '../../../lib/utils/cx';

import { useAppDispatch, useAppSelector } from '../../../redux/hooks';
import {
  getUIDesignerSnapEnabled,
  getUIDesignerTool,
  setUIDesignerSnap,
  setUIDesignerTool,
} from '../../../redux/ui';
import { UIDesignerTool } from '../../../redux/ui/types';
import { useOutsideClick } from '../../../hooks/useOutsideClick';
import { ToolbarButton } from '../../Toolbar/ToolbarButton';

import '../../Toolbar/Gizmos/Gizmos.css';

export const Tools = () => {
  const dispatch = useAppDispatch();
  const tool = useAppSelector(getUIDesignerTool);
  const snapEnabled = useAppSelector(getUIDesignerSnapEnabled);
  const [showPanel, setShowPanel] = useState(false);

  const ref = useOutsideClick(useCallback(() => setShowPanel(false), []));
  const handleTogglePanel = useCallback(() => setShowPanel(v => !v), []);
  const select = useCallback(
    (t: UIDesignerTool) => dispatch(setUIDesignerTool({ tool: t })),
    [dispatch],
  );
  const handleToggleSnap = useCallback(
    () => dispatch(setUIDesignerSnap({ enabled: !snapEnabled })),
    [dispatch, snapEnabled],
  );

  const SnapIcon = snapEnabled ? BiCheckboxChecked : BiCheckbox;

  return (
    <div
      className="Gizmos"
      ref={ref}
    >
      <div className="ui-designer-gizmo-group ui-designer-segmented">
        <ToolbarButton
          className="gizmo free ui-designer-toggle"
          aria-pressed={tool === UIDesignerTool.FREE}
          onClick={() => select(UIDesignerTool.FREE)}
          title={t('Free — move and resize')}
        />
        <ToolbarButton
          className="gizmo position ui-designer-toggle"
          aria-pressed={tool === UIDesignerTool.MOVE}
          onClick={() => select(UIDesignerTool.MOVE)}
          title={t('Move')}
        />
        <ToolbarButton
          className="gizmo rotation ui-designer-toggle"
          disabled
          title={t('Rotation is not available for UI layouts')}
        />
        <ToolbarButton
          className="gizmo scale ui-designer-toggle"
          aria-pressed={tool === UIDesignerTool.RESIZE}
          onClick={() => select(UIDesignerTool.RESIZE)}
          title={t('Resize')}
        />
      </div>
      <button
        type="button"
        className="open-panel ui-designer-icon-btn"
        aria-label={t('Snap options')}
        aria-expanded={showPanel}
        onClick={handleTogglePanel}
      >
        <BsCaretDown />
      </button>
      <div className={cx('panel', { visible: showPanel })}>
        <div className="title">
          <label>{t('Snap')}</label>
          <SnapIcon
            className="icon"
            onClick={handleToggleSnap}
          />
        </div>
      </div>
    </div>
  );
};

export default React.memo(Tools);
