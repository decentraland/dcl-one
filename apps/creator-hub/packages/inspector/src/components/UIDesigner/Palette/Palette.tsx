import React from 'react';
import { useDrag } from 'react-dnd';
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
      aria-label={`Add ${entry.label}`}
      aria-disabled={!enabled}
      title={enabled ? `Drag onto the canvas to add a ${entry.label}` : disabledTitle}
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
    ? 'Not available while the MobileHUD is selected'
    : 'Create a GUI first to add elements';
  return (
    <section
      className="ui-designer-palette-section"
      aria-labelledby="ui-designer-palette-title"
    >
      <h2
        className="ui-designer-palette-title"
        id="ui-designer-palette-title"
      >
        Nodes
      </h2>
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
    </section>
  );
};

export const Palette = React.memo(PaletteComponent);

export default Palette;
