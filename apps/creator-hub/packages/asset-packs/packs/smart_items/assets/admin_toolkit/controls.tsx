/** @jsx ReactEcs.createElement */
import ReactEcs, {
  Input,
  Label,
  UiEntity,
  type UiBackgroundProps,
  type UiTransformProps,
} from '@dcl/sdk/react-ecs';
import type { Color4 } from '@dcl/sdk/math';
import type { IEngine } from '@dcl/sdk/ecs';
import { getContentUrl } from './gatekeeper';
import { COLORS, RADIUS, SPACING, TYPE } from './theme';
import { clearInterval, setInterval } from './video';

// The controls that the tabs draw: icons, titles, buttons, a copy button, a segmented control, a
// slider, a dialog frame, a text field.

/** The panel's line icons, white, tinted through the background color. */
export type IconName =
  | 'users'
  | 'tv'
  | 'bolt'
  | 'message'
  | 'chevron'
  | 'play'
  | 'broadcast'
  | 'clock'
  | 'mic'
  | 'copy'
  | 'eye'
  | 'volume'
  | 'presentation'
  | 'star'
  | 'power'
  | 'refresh'
  | 'plus'
  | 'shield'
  | 'ban'
  | 'eyeoff'
  | 'trash'
  | 'send'
  | 'help'
  | 'pause'
  | 'loop'
  | 'arrowL'
  | 'arrowR'
  | 'stop';

/** The address of a picture in this item's `assets` folder, as the asset packs host it. */
export function assetUrl(path: string) {
  return `${getContentUrl()}/admin_toolkit/assets/${path}`;
}

export function iconUrl(name: IconName) {
  return assetUrl(`icons/reskin/${name}.png`);
}

// ── Icons, titles and cards ────────────────────────────────────────────────────

/** One of the panel's line icons, in any color. */
export function Icon({
  name,
  size = 16,
  color = COLORS.textPrimary,
  uiTransform,
}: {
  name: IconName;
  size?: number;
  color?: Color4;
  uiTransform?: UiTransformProps;
}) {
  return (
    <UiEntity
      uiTransform={{ width: size, height: size, ...uiTransform }}
      uiBackground={{ textureMode: 'stretch', color, texture: { src: iconUrl(name) } }}
    />
  );
}

/** One of the panel's tabs, in its header. */
export function IconTab({
  name,
  active,
  enabled = true,
  onClick,
}: {
  name: IconName;
  active: boolean;
  enabled?: boolean;
  onClick: () => void;
}) {
  return (
    <UiEntity
      uiTransform={{
        display: enabled ? 'flex' : 'none',
        width: 32,
        height: 32,
        borderRadius: RADIUS.sm,
        alignItems: 'center',
        justifyContent: 'center',
        margin: { left: SPACING.xs },
      }}
      uiBackground={{ color: active ? COLORS.primary : COLORS.transparent }}
      onMouseDown={onClick}
    >
      <Icon
        name={name}
        size={17}
        color={active ? COLORS.white : COLORS.textSecondary}
      />
    </UiEntity>
  );
}

/** The green "Active" mark. */
export function ActivePill() {
  // The radius is half the height: react-ecs draws a larger one as an ellipse.
  return (
    <UiEntity
      uiTransform={{
        height: 22,
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        alignSelf: 'center',
        borderRadius: 11,
        padding: { left: 10, right: 10 },
      }}
      uiBackground={{ color: COLORS.successBg }}
    >
      <UiEntity
        uiTransform={{ width: 6, height: 6, borderRadius: 3, margin: { right: 5 } }}
        uiBackground={{ color: COLORS.success }}
      />
      <Label
        value="Active"
        fontSize={TYPE.label}
        color={COLORS.success}
      />
    </UiEntity>
  );
}

/** A section's title, with something at its right end. */
export function SectionHeader({
  title,
  right,
}: {
  title: string;
  right?: ReactEcs.JSX.Element | false;
}) {
  return (
    <UiEntity
      uiTransform={{
        width: '100%',
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
      }}
    >
      <Label
        value={`<b>${title}</b>`}
        fontSize={TYPE.title}
        color={COLORS.textPrimary}
      />
      {right}
    </UiEntity>
  );
}

/** The name of a field, above it. */
export function FieldLabel({ text }: { text: string }) {
  return (
    <Label
      value={text}
      fontSize={TYPE.label}
      color={COLORS.textSecondary}
      uiTransform={{ margin: { bottom: SPACING.sm } }}
    />
  );
}

/** A card. */
export function Surface({
  children,
  uiTransform,
}: {
  children?: ReactEcs.JSX.Element | (ReactEcs.JSX.Element | false)[];
  uiTransform?: UiTransformProps;
}) {
  return (
    <UiEntity
      uiTransform={{
        width: '100%',
        flexDirection: 'column',
        borderRadius: RADIUS.lg,
        borderWidth: 1,
        borderColor: COLORS.border,
        ...uiTransform,
      }}
      uiBackground={{ color: COLORS.surface }}
    >
      {children}
    </UiEntity>
  );
}

/** An icon in a tinted square. */
export function IconBadge({ name, variant }: { name: IconName; variant: 'magenta' | 'blue' }) {
  return (
    <UiEntity
      uiTransform={{
        width: 34,
        height: 34,
        borderRadius: 9,
        alignItems: 'center',
        justifyContent: 'center',
        flexShrink: 0,
      }}
      uiBackground={{ color: variant === 'magenta' ? COLORS.badgeMagenta : COLORS.badgeBlue }}
    >
      <Icon
        name={name}
        size={17}
        color={variant === 'magenta' ? COLORS.primary : COLORS.info}
      />
    </UiEntity>
  );
}

export function Divider({ uiTransform }: { uiTransform?: UiTransformProps }) {
  return (
    <UiEntity
      uiTransform={{ width: '100%', height: 1, ...uiTransform }}
      uiBackground={{ color: COLORS.divider }}
    />
  );
}

// ── Button ─────────────────────────────────────────────────────────────────────

// A text button has no border and no fill: only its label.
export type ButtonVariant = 'primary' | 'secondary' | 'text';

// Gap between the button's edge and its white hover ring.
const HOVER_RING_GAP = 3;
const hovered = new Set<string>();

export type ButtonProps = {
  id: string;
  value?: string;
  variant?: ButtonVariant;
  fontSize?: number;
  color?: Color4;
  disabled?: boolean;
  icon?: string;
  iconTransform?: UiTransformProps;
  iconBackground?: UiBackgroundProps;
  iconRight?: string;
  iconRightTransform?: UiTransformProps;
  iconRightBackground?: UiBackgroundProps;
  onlyIcon?: boolean;
  labelTransform?: UiTransformProps;
  uiTransform?: UiTransformProps;
  onMouseDown?: () => void;
};

/** A filled (primary), outlined (secondary) or bare (text) button with the panel's white hover ring. */
export function Button({
  id,
  value,
  variant = 'primary',
  fontSize = TYPE.button,
  color = COLORS.textOnPrimary,
  disabled = false,
  icon,
  iconTransform,
  iconBackground,
  iconRight,
  iconRightTransform,
  iconRightBackground,
  onlyIcon,
  labelTransform,
  uiTransform,
  onMouseDown,
}: ButtonProps) {
  const primary = variant === 'primary';
  const hover = !disabled && hovered.has(id);
  const radius =
    typeof uiTransform?.borderRadius === 'number' ? uiTransform.borderRadius : RADIUS.sm;
  ReactEcs.useEffect(() => () => void hovered.delete(id), []);

  return (
    <UiEntity
      uiTransform={{
        borderColor:
          primary || variant === 'text'
            ? COLORS.transparent
            : disabled
              ? COLORS.borderSubtle
              : COLORS.border,
        borderWidth: 2,
        borderRadius: RADIUS.sm,
        alignItems: 'center',
        justifyContent: 'center',
        ...uiTransform,
      }}
      uiBackground={{
        color: !primary
          ? COLORS.transparent
          : disabled
            ? COLORS.disabledBackground
            : COLORS.primary,
      }}
      onMouseDown={() => {
        if (!disabled) onMouseDown?.();
      }}
      onMouseEnter={() => hovered.add(id)}
      onMouseLeave={() => hovered.delete(id)}
    >
      {icon && (
        <UiEntity
          uiTransform={iconTransform}
          uiBackground={{ texture: { src: icon }, textureMode: 'stretch', ...iconBackground }}
        />
      )}
      {!onlyIcon && !!value ? (
        <Label
          value={value}
          color={disabled ? COLORS.textDisabled : color}
          fontSize={fontSize}
          uiTransform={labelTransform}
        />
      ) : null}
      {iconRight && (
        <UiEntity
          uiTransform={iconRightTransform}
          uiBackground={{
            texture: { src: iconRight },
            textureMode: 'stretch',
            ...iconRightBackground,
          }}
        />
      )}
      {hover && (
        <UiEntity
          uiTransform={{
            positionType: 'absolute',
            position: {
              top: -HOVER_RING_GAP,
              left: -HOVER_RING_GAP,
              right: -HOVER_RING_GAP,
              bottom: -HOVER_RING_GAP,
            },
            borderColor: COLORS.white,
            borderWidth: 2,
            borderRadius: radius + HOVER_RING_GAP,
          }}
        />
      )}
    </UiEntity>
  );
}

/** A magenta (filled) or outlined button with an optional leading icon. */
export function PillButton({
  id,
  label,
  iconName,
  variant,
  onClick,
  disabled,
  uiTransform,
}: {
  id: string;
  label: string;
  iconName?: IconName;
  variant: 'filled' | 'outlined';
  onClick: () => void;
  disabled?: boolean;
  uiTransform?: UiTransformProps;
}) {
  const filled = variant === 'filled';
  const fg = filled ? COLORS.white : COLORS.textTertiary;
  return (
    <Button
      id={id}
      value={`<b>${label}</b>`}
      variant={filled ? 'primary' : 'secondary'}
      fontSize={TYPE.body}
      color={fg}
      disabled={disabled}
      icon={iconName ? iconUrl(iconName) : undefined}
      iconTransform={
        iconName ? { width: 15, height: 15, margin: { right: SPACING.sm } } : undefined
      }
      iconBackground={iconName ? { color: fg } : undefined}
      uiTransform={{
        height: 40,
        borderRadius: RADIUS.md,
        alignItems: 'center',
        justifyContent: 'center',
        padding: { left: 16, right: 16 },
        ...uiTransform,
      }}
      onMouseDown={onClick}
    />
  );
}

// How long the Copy button says "Copied".
const COPIED_FOR_MS = 2000;
// When each Copy button stops saying "Copied". The panel is drawn every frame.
const copiedUntil = new Map<string, number>();

/** An outlined Copy button that says "Copied" for two seconds after a click. */
export function CopyButton({ id, onCopy }: { id: string; onCopy: () => void }) {
  const box: UiTransformProps = {
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: RADIUS.sm,
    flexShrink: 0,
    padding: { left: SPACING.lg, right: SPACING.lg, top: SPACING.sm, bottom: SPACING.sm },
  };

  if (Date.now() < (copiedUntil.get(id) ?? 0)) {
    return (
      <UiEntity
        uiTransform={box}
        uiBackground={{ color: COLORS.surfaceHover }}
      >
        <Label
          value="<b>Copied</b>"
          color={COLORS.textOnPrimary}
          fontSize={TYPE.label}
        />
      </UiEntity>
    );
  }
  return (
    <Button
      id={id}
      value="Copy"
      variant="secondary"
      fontSize={TYPE.label}
      color={COLORS.textTertiary}
      icon={iconUrl('copy')}
      iconTransform={{ width: 14, height: 14, margin: { right: 5 } }}
      iconBackground={{ color: COLORS.textTertiary }}
      uiTransform={box}
      onMouseDown={() => {
        copiedUntil.set(id, Date.now() + COPIED_FOR_MS);
        onCopy();
      }}
    />
  );
}

/** A link row inside a card: a tinted icon badge, a title and description, and a Copy button. */
export function CopyRow({
  id,
  badge,
  badgeVariant,
  title,
  description,
  onCopy,
}: {
  id: string;
  badge: IconName;
  badgeVariant: 'magenta' | 'blue';
  title: string;
  description: string;
  onCopy: () => void;
}) {
  return (
    <UiEntity
      uiTransform={{
        width: '100%',
        flexDirection: 'row',
        alignItems: 'center',
        padding: { left: SPACING.xl, right: SPACING.xl, top: SPACING.lg, bottom: SPACING.lg },
      }}
    >
      <IconBadge
        name={badge}
        variant={badgeVariant}
      />
      <UiEntity
        uiTransform={{
          flexGrow: 1,
          flexBasis: 0,
          flexDirection: 'column',
          margin: { left: SPACING.lg },
        }}
      >
        <Label
          value={`<b>${title}</b>`}
          fontSize={TYPE.body}
          color={COLORS.textPrimary}
        />
        <Label
          value={description}
          fontSize={TYPE.small}
          color={COLORS.textSecondary}
        />
      </UiEntity>
      <CopyButton
        id={id}
        onCopy={onCopy}
      />
    </UiEntity>
  );
}

/** A row of options of which one is on, such as the media sources URL, DCL Cast and Stream. */
export function Segmented<T extends string>({
  options,
  selected,
  onSelect,
}: {
  options: { key: T; label: string; icon: IconName }[];
  selected: T | undefined;
  onSelect: (key: T) => void;
}) {
  return (
    <UiEntity
      uiTransform={{
        width: '100%',
        flexDirection: 'row',
        padding: SPACING.xxs,
        borderRadius: RADIUS.md,
        borderWidth: 1,
        borderColor: COLORS.border,
      }}
      uiBackground={{ color: COLORS.surface }}
    >
      {options.map(option => {
        const active = option.key === selected;
        return (
          <UiEntity
            key={option.key}
            uiTransform={{
              flexGrow: 1,
              flexBasis: 0,
              height: 32,
              flexDirection: 'row',
              alignItems: 'center',
              justifyContent: 'center',
              borderRadius: RADIUS.sm,
              margin: { left: SPACING.xxs, right: SPACING.xxs },
            }}
            uiBackground={{ color: active ? COLORS.primary : COLORS.transparent }}
            onMouseDown={() => onSelect(option.key)}
          >
            <Icon
              name={option.icon}
              size={15}
              color={active ? COLORS.white : COLORS.textSecondary}
              uiTransform={{ margin: { right: SPACING.sm } }}
            />
            <Label
              value={active ? `<b>${option.label}</b>` : option.label}
              fontSize={TYPE.body}
              color={active ? COLORS.white : COLORS.textSecondary}
            />
          </UiEntity>
        );
      })}
    </UiEntity>
  );
}

/** A small icon and text that act as a link, such as Reset room. */
export function ActionLink({
  label,
  iconName,
  color = COLORS.textSecondary,
  onClick,
}: {
  label: string;
  iconName: IconName;
  color?: Color4;
  onClick: () => void;
}) {
  return (
    <UiEntity
      uiTransform={{ flexDirection: 'row', alignItems: 'center' }}
      // An element is hit-tested only with a background, even a transparent one.
      uiBackground={{ color: COLORS.transparent }}
      onMouseDown={onClick}
    >
      <Icon
        name={iconName}
        size={14}
        color={color}
        uiTransform={{ margin: { right: 5 } }}
      />
      <Label
        value={label}
        fontSize={TYPE.caption}
        color={color}
      />
    </UiEntity>
  );
}

/** A help icon that opens a page. */
export function HelpIcon({ onClick }: { onClick: () => void }) {
  return (
    <UiEntity
      uiTransform={{ width: 16, height: 16 }}
      uiBackground={{ color: COLORS.transparent }}
      onMouseDown={onClick}
    >
      <Icon
        name="help"
        size={16}
        color={COLORS.textSecondary}
      />
    </UiEntity>
  );
}

/**
 * A volume slider. react-ecs has no drag, so the track is split into `steps` clickable cells that
 * span 0 to 1; the leftmost one mutes.
 */
export function Slider({
  value,
  onSet,
  steps = 11,
}: {
  value: number;
  onSet: (value: number) => void;
  steps?: number;
}) {
  const filled = Math.max(0, Math.min(1, value));
  const cells = Math.max(2, steps);
  return (
    <UiEntity
      uiTransform={{
        flexGrow: 1,
        flexBasis: 0,
        height: 18,
        flexDirection: 'column',
        justifyContent: 'center',
      }}
    >
      <UiEntity
        uiTransform={{ width: '100%', height: 4, borderRadius: 2 }}
        uiBackground={{ color: COLORS.surfaceHover }}
      >
        <UiEntity
          uiTransform={{
            positionType: 'absolute',
            position: { left: 0, top: 0, bottom: 0 },
            width: `${filled * 100}%`,
            borderRadius: 2,
          }}
          uiBackground={{ color: COLORS.primary }}
        >
          <UiEntity
            uiTransform={{
              positionType: 'absolute',
              position: { right: -6, top: -6 },
              width: 16,
              height: 16,
              borderRadius: 8,
            }}
            uiBackground={{ color: COLORS.white }}
          />
        </UiEntity>
      </UiEntity>
      <UiEntity
        uiTransform={{
          positionType: 'absolute',
          position: { left: 0, top: 0 },
          width: '100%',
          height: 18,
          flexDirection: 'row',
        }}
      >
        {Array.from({ length: cells }).map((_, i) => (
          <UiEntity
            key={`cell-${i}`}
            uiTransform={{ flexGrow: 1, flexBasis: 0, height: 18 }}
            uiBackground={{ color: COLORS.transparent }}
            onMouseDown={() => onSet(i / (cells - 1))}
          />
        ))}
      </UiEntity>
    </UiEntity>
  );
}

/**
 * A one-line text input. The Input itself is the whole 40 px box, with the border, radius and
 * background: on the Unity explorer an Input only one line high, centred in a frame, showed no
 * typed text or placeholder, and both explorers centre a middle-left input's text vertically.
 */
export function TextField({
  value,
  placeholder,
  onChange,
  invalid = false,
  uiTransform,
}: {
  value: string;
  placeholder: string;
  onChange: (value: string) => void;
  invalid?: boolean;
  uiTransform?: UiTransformProps;
}) {
  return (
    <Input
      onChange={onChange}
      value={value}
      fontSize={TYPE.body}
      textAlign="middle-left"
      placeholder={placeholder}
      placeholderColor={COLORS.inputPlaceholder}
      color={COLORS.inputText}
      uiBackground={{ color: COLORS.inputBackground }}
      uiTransform={{
        height: TEXT_FIELD_HEIGHT,
        borderRadius: RADIUS.md,
        borderWidth: 1,
        borderColor: invalid ? COLORS.danger : COLORS.inputBorder,
        ...uiTransform,
      }}
    />
  );
}

export const TEXT_FIELD_HEIGHT = 40;

/** Three dots that light up in turn while something loads. */
export function LoadingDots({
  engine,
  uiTransform,
}: {
  engine: IEngine;
  uiTransform?: UiTransformProps;
}) {
  const [frame, setFrame] = ReactEcs.useState(0);
  ReactEcs.useEffect(() => {
    let next = 0;
    const timer = setInterval(
      engine,
      () => {
        next = (next + 1) % 4;
        setFrame(next);
      },
      340,
    );
    return () => clearInterval(engine, timer);
  }, []);

  return (
    <UiEntity
      uiTransform={{
        flexDirection: 'row',
        justifyContent: 'center',
        alignItems: 'center',
        ...uiTransform,
      }}
    >
      {[1, 2, 3].map(i => (
        <UiEntity
          key={`dot-${i}`}
          uiTransform={{ width: 10, height: 10, borderRadius: 5, margin: { right: 8 } }}
          uiBackground={{ color: frame >= i ? COLORS.primary : COLORS.borderSubtle }}
        />
      ))}
    </UiEntity>
  );
}

/** A red error line with the error icon. */
export function ErrorLine({ text }: { text: string }) {
  return (
    <UiEntity
      uiTransform={{
        flexDirection: 'row',
        justifyContent: 'center',
        alignItems: 'center',
        margin: { top: 10 },
        width: '100%',
      }}
    >
      <UiEntity
        uiTransform={{ width: 25, height: 25, margin: { right: 10 }, flexShrink: 0 }}
        uiBackground={{ textureMode: 'stretch', texture: { src: assetUrl('icons/error.png') } }}
      />
      <Label
        uiTransform={{ width: 'auto', maxWidth: '90%' }}
        value={`<b>${text}</b>`}
        color={COLORS.danger}
        fontSize={TYPE.label}
      />
    </UiEntity>
  );
}

/** A dialog in the middle of the screen, with a title, a close button and an optional footer. */
export function Dialog({
  id,
  title,
  onClose,
  children,
  footer,
  titleFontSize = 24,
  headerIcon,
  headerIconSize = 30,
  headerMarginBottom = 24,
  counterText,
  counterFontSize = 16,
  width = 675,
  height,
  padding = 24,
}: {
  id: string;
  title: string;
  onClose: () => void;
  children?: ReactEcs.JSX.Element;
  footer?: ReactEcs.JSX.Element;
  titleFontSize?: number;
  headerIcon?: UiBackgroundProps;
  headerIconSize?: number;
  headerMarginBottom?: number;
  counterText?: string;
  counterFontSize?: number;
  width?: number;
  height?: number;
  padding?: number;
}) {
  return (
    <UiEntity
      uiTransform={{
        width: '100%',
        height: '100%',
        positionType: 'absolute',
        justifyContent: 'center',
        alignItems: 'center',
        flexDirection: 'row',
      }}
    >
      <UiEntity
        uiTransform={{
          width,
          ...(height !== undefined && { height }),
          maxHeight: 679,
          minHeight: 479,
          padding,
          flexDirection: 'column',
          justifyContent: 'space-between',
          borderRadius: RADIUS.lg,
        }}
        uiBackground={{ color: COLORS.surfaceElevated }}
      >
        <UiEntity uiTransform={{ flexDirection: 'column', flexGrow: 1 }}>
          <UiEntity
            uiTransform={{
              justifyContent: 'flex-start',
              alignItems: 'center',
              margin: { bottom: headerMarginBottom },
            }}
          >
            {headerIcon && (
              <UiEntity
                uiTransform={{
                  width: headerIconSize,
                  height: headerIconSize,
                  margin: { right: 10 },
                }}
                uiBackground={headerIcon}
              />
            )}
            <Label
              value={`<b>${title}</b>`}
              fontSize={titleFontSize}
              color={COLORS.textPrimary}
            />
            {counterText && (
              <Label
                value={counterText}
                fontSize={counterFontSize}
                color={COLORS.textSecondary}
                uiTransform={{ margin: { left: 8 } }}
              />
            )}
            <Button
              id={`close-${id}-modal`}
              onlyIcon
              icon={assetUrl('icons/close.png')}
              variant="secondary"
              uiTransform={{
                position: { right: 0 },
                positionType: 'absolute',
                borderColor: COLORS.transparent,
              }}
              iconTransform={{ width: 32, height: 32 }}
              onMouseDown={onClose}
            />
          </UiEntity>
          {children}
        </UiEntity>
        {footer}
      </UiEntity>
    </UiEntity>
  );
}
