import type { IEngine } from '@dcl/ecs';
// oxlint-disable-next-line no-unused-vars -- ReactEcs is the JSX factory
import ReactEcs, { UiEntity } from '@dcl/react-ecs';
import { isMobile } from '@dcl/sdk/platform';
import { openExternalUrl } from '~system/RestrictedActions';
import { getComponents } from '../definitions';
import { Button } from './Button';
import { icon } from './icons';
import { COLORS, RADIUS, SPACING, TYPE } from './theme';
import type { State } from './types';

const EDGE_MARGIN = 16;
// Below the button that opens the admin panel, which on a phone is at the top of the same area.
const MOBILE_ADMIN_TOP = 78;

// Player-facing row of admin-defined link buttons, pinned top-center: the middle half of the
// canvas. On a phone the outer quarters hold the Explorer's own controls (see the safe-area note in
// index.tsx), and the open admin panel covers the middle, so the links hide behind it.
export function LinkButtons({
  engine,
  state,
  isAdmin = false,
}: {
  engine: IEngine;
  state: State;
  isAdmin?: boolean;
}) {
  const mobile = isMobile();
  const { LinkButtons } = getComponents(engine);
  const links = (LinkButtons.getOrNull(state.adminToolkitUiEntity)?.links ?? []).filter(
    link => !link.hidden,
  );

  if (links.length === 0 || (mobile && isAdmin && state.panelOpen)) return null;

  return (
    <UiEntity
      uiTransform={{
        positionType: 'absolute',
        position: { top: mobile && isAdmin ? MOBILE_ADMIN_TOP : EDGE_MARGIN, left: '25%' },
        width: '50%',
        flexDirection: 'row',
        justifyContent: 'center',
        flexWrap: 'wrap',
      }}
    >
      {links.map(link => (
        <Button
          key={link.id}
          id={`link_button_${link.id}`}
          value={`<b>${link.name}</b>`}
          variant="secondary"
          fontSize={mobile ? TYPE.label : TYPE.title}
          icon={icon('link')}
          iconTransform={{
            width: mobile ? 14 : 18,
            height: mobile ? 14 : 18,
            flexShrink: 0,
            margin: { right: mobile ? SPACING.sm : SPACING.md },
          }}
          iconBackground={{ color: COLORS.primary }}
          uiBackground={{ color: COLORS.panel }}
          uiTransform={{
            height: mobile ? 36 : 48,
            flexShrink: 0,
            borderRadius: mobile ? RADIUS.md : RADIUS.lg,
            borderWidth: 1,
            alignItems: 'center',
            justifyContent: 'center',
            padding: mobile
              ? { left: SPACING.lg, right: SPACING.lg }
              : { left: SPACING.xxl, right: SPACING.xxl },
            margin: mobile
              ? { left: SPACING.xxs, right: SPACING.xxs, bottom: SPACING.sm }
              : { left: SPACING.sm, right: SPACING.sm, bottom: SPACING.lg },
          }}
          onMouseDown={() => void openExternalUrl({ url: link.url })}
        />
      ))}
    </UiEntity>
  );
}
