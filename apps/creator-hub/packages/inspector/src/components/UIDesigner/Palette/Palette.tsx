import React from 'react';
import { useDrag } from 'react-dnd';
import { t } from '../../../lib/i18n';
import { cx } from '../../../lib/utils/cx';

import { useAppSelector } from '../../../redux/hooks';
import { getMobileHudSelected } from '../../../redux/ui-designer';
import { useCodeState } from '../code/store';
import { WIDGET_LIST, type WidgetDef } from '../shared/widget-catalog';
import { UI_DESIGNER_DND_TYPE, type UIDesignerDragItem } from '../shared/dnd';

const PaletteCard: React.FC<{ entry: WidgetDef; enabled: boolean; disabledTitle: string }> = ({
  entry,
  enabled,
  disabledTitle,
}) => {
  const [{ isDragging }, drag] = useDrag<UIDesignerDragItem, unknown, { isDragging: boolean }>(
    () => ({
      type: UI_DESIGNER_DND_TYPE,
      item: { source: 'palette', type: entry.type, preset: entry.preset },
      canDrag: enabled,
      collect: monitor => ({ isDragging: monitor.isDragging() }),
    }),
    [entry.type, entry.preset, enabled],
  );

  return (
    <div
      ref={drag as unknown as React.Ref<HTMLDivElement>}
      className={cx('ui-designer-palette-card', { disabled: !enabled })}
      style={{ opacity: isDragging ? 0.4 : 1 }}
      aria-label={t('Add {label}', { label: entry.label })}
      aria-disabled={!enabled}
      title={
        enabled ? t('Drag onto the canvas to add a {label}', { label: entry.label }) : disabledTitle
      }
    >
      <span className="ui-designer-palette-icon">{entry.icon}</span>
      <span className="ui-designer-palette-label">{entry.label}</span>
    </div>
  );
};

const PaletteComponent: React.FC = () => {
  const { roots, filename } = useCodeState();
  const mobileHudSelected = useAppSelector(getMobileHudSelected);
  const enabled = (roots.length > 0 || filename !== null) && !mobileHudSelected;
  const disabledTitle = mobileHudSelected
    ? t('Not available while the MobileHUD is selected')
    : t('Create a GUI first to add elements');
  return (
    <div className="ui-designer-palette">
      {WIDGET_LIST.map(entry => (
        <PaletteCard
          key={entry.id}
          entry={entry}
          enabled={enabled}
          disabledTitle={disabledTitle}
        />
      ))}
    </div>
  );
};

export const Palette = React.memo(PaletteComponent);

export default Palette;
