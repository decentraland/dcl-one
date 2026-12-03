import type {
  AnchorHTMLAttributes,
  ButtonHTMLAttributes,
  ComponentPropsWithoutRef,
  ForwardedRef,
  KeyboardEvent,
  MouseEvent,
  ReactNode,
  Ref
} from 'react'
import { forwardRef } from 'react'
import styles from './Button.module.css'
import creators from './CreatorButton.module.css'
import { secureRel } from '../../link.helpers'

type AccessibleName = { 'aria-label': string } | { 'aria-labelledby': string }
type NamedContent = Exclude<ReactNode, null | undefined | boolean>
type Content = { children: NamedContent } | { label: NamedContent } | AccessibleName
type Variant =
  | 'primary'
  | 'secondary'
  | 'secondaryLight'
  | 'outline'
  | 'dark'
  | 'text'
  | 'outlineOnLight'
  | 'tertiary'
  | 'quaternary'
  | 'inverse'
  | 'iconOnly'
  | 'inline'
type NativeProps =
  | (Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children'> & {
      href?: never
      ref?: Ref<HTMLButtonElement>
    })
  | (Omit<AnchorHTMLAttributes<HTMLAnchorElement>, 'children' | 'type'> & {
      href: string
      disabled?: boolean
      type?: never
      ref?: Ref<HTMLAnchorElement>
    })

/** The Explorer HUD's looks: a fill or an outline over a scene, a panel or a dialog. */
export type ButtonHudVariant =
  | 'primary'
  | 'secondary'
  | 'ghost'
  | 'light'
  | 'outline'
  | 'accent'
  | 'dark'
  | 'tint'
  | 'scrim'
  | 'faint'
  | 'veil'
  | 'glass'
  | 'shade'
  | 'clear'
  | 'darkOutline'
  | 'whisper'
  | 'method'
  | 'navigate'
  | 'navigateExit'
/** `bare` takes its size from the caller's class and is not dimmed while disabled. */
export type ButtonHudSize =
  | 'sm'
  | 'md'
  | 'lg'
  | 'row'
  | 'card'
  | 'cardSm'
  | 'header'
  | 'modal'
  | 'dialog'
  | 'cta'
  | 'start'
  | 'bare'

type DefaultLook = (
  | { variant?: Exclude<Variant, 'inline'> }
  | {
      /**
       * Not in Figma: a button set in running text, read as a link. It takes the surrounding text's font and
       * colour, keeps its case, has no box, and underlines on hover. It takes no `size`, `viewport`, icon,
       * `contentLayout` or loading state.
       */
      variant: 'inline'
      iconOnly?: false
      contentLayout?: never
      size?: never
      viewport?: never
      loading?: never
      leadingIcon?: never
      trailingIcon?: never
      startIcon?: never
      endIcon?: never
    }
) & {
  appearance?: 'default'
  size?: 'xl' | 'lg' | 'md' | 'sm'
  /** Responsive uses the mobile dimensions below 768px or with a coarse primary pointer. */
  viewport?: 'desktop' | 'mobile' | 'responsive'
  loading?: boolean
  leadingIcon?: ReactNode
  trailingIcon?: ReactNode
  startIcon?: ReactNode
  endIcon?: ReactNode
  forceState?: 'hover' | 'pressed' | 'focus'
  contentLayout?: 'intrinsic' | 'fill'
  fullWidth?: never
  creatorIcon?: never
  creatorEdge?: never
  creatorIconTone?: never
} & ({ iconOnly?: false } | ({ iconOnly: true } & AccessibleName)) &
  ({ variant?: Exclude<Variant, 'iconOnly'> } | ({ variant: 'iconOnly' } & AccessibleName)) &
  ({ tone?: never } | { tone?: 'danger'; variant?: 'primary' | 'outline'; iconOnly?: false }) &
  (
    | { round?: never }
    | {
        /**
         * A small round icon-only button this many pixels across, set beside text or on a picture.
         * It takes no `size` or `viewport`, and three looks: `text` (no fill, the secondary text
         * colour), `outline` (the surface fill with a hairline border) and `dark` (the brand surface
         * fill with a faint 2px ring, for a picture on a dialog). Figma's `button-icon` set draws
         * round icons at 16, 22, 32, 40, 48 and 56px without a border, so these sizes and looks
         * follow the Sites controls instead.
         */
        round: ButtonRound
        iconOnly: true
        variant: 'text' | 'outline' | 'dark'
        size?: never
        viewport?: never
        tone?: never
      }
  ) &
  (
    | { iconSize?: never }
    | {
        /** Not in Figma: the width and height of an icon-only Button's icon, whatever the icon's own size. */
        iconSize: ButtonIconSize
        iconOnly: true
      }
    | { iconSize: ButtonIconSize; variant: 'iconOnly' }
  )

/** The diameters of a `round` icon-only Button. */
export type ButtonRound = 24 | 28 | 34
/** The icon sizes an icon-only Button can force. */
export type ButtonIconSize = 14 | 16 | 20 | 24

/** The fill of the Explorer HUD's icon control. */
export type ButtonHudControlVariant = 'ghost' | 'solid' | 'dark' | 'faint'

/**
 * Not in Figma: the Explorer HUD's button. Its content is the button's own children, laid out in a
 * row 8px apart, and it has no loading state or icon slots.
 */
type HudLook = {
  appearance: 'hud'
  control?: never
  active?: never
  variant?: ButtonHudVariant
  size?: ButtonHudSize
  /** Overrides the size's corner radius. */
  radius?: 'md' | 'button' | 'pill'
}

/**
 * Not in Figma: the Explorer HUD's icon control (close, back, a menu's toggle, a count). `square`,
 * `circle` and `pill` are a 30px box (`sm` 26px, `lg` 32px; a pill grows to its content) with a
 * `ghost` fill unless `variant` says otherwise. As a button it sets `aria-pressed` from `active`;
 * pass `aria-pressed={undefined}` for a control that is not a toggle. As a link it sets none.
 */
type HudControlLook = {
  appearance: 'hud'
  control: 'square' | 'circle' | 'pill'
  variant?: ButtonHudControlVariant
  size?: 'sm' | 'md' | 'lg'
  /** The selected or pressed look. */
  active?: boolean
  radius?: never
}

/**
 * Not in Figma: the dark button of a full-screen HUD header, with a faint ring that keeps it
 * readable over a busy background. `header` is a 40px circle and `headerPill` a 46px pill.
 */
type HudHeaderLook = {
  appearance: 'hud'
  control: 'header' | 'headerPill'
  variant?: never
  size?: never
  active?: never
  radius?: never
}

export type CreatorDesktopButtonVariant = 'primary' | 'secondary' | 'ghost' | 'text' | 'outline'
export type CreatorWebButtonVariant =
  'primary' | 'gradient' | 'secondary' | 'dark' | 'glass' | 'light' | 'ghost'
export type CreatorWebButtonSize = 'md' | 'sm' | 'icon' | 'compact' | 'lg' | 'hero'

type CreatorLook = (
  | {
      appearance: 'creator-desktop'
      variant?: CreatorDesktopButtonVariant
      size?: 'sm' | 'md' | 'lg'
      tone?: 'danger' | 'success' | 'warning' | 'neutral'
    }
  | {
      appearance: 'creator-web'
      variant?: CreatorWebButtonVariant
      size?: CreatorWebButtonSize
      tone?: never
    }
) & {
  startIcon?: ReactNode
  endIcon?: ReactNode
  fullWidth?: boolean
  creatorIcon?: 'small' | 'medium' | 'large'
  creatorEdge?: 'start' | 'end'
  creatorIconTone?: 'default' | 'inherit' | 'primary'
  loading?: boolean
  viewport?: never
  leadingIcon?: never
  trailingIcon?: never
  iconOnly?: never
  iconSize?: never
  round?: never
  forceState?: never
  contentLayout?: never
}

type CreatorDesktopOptions = {
  variant?: CreatorDesktopButtonVariant
  size?: 'sm' | 'md' | 'lg'
  tone?: 'danger' | 'success' | 'warning' | 'neutral'
  startIcon?: ReactNode
  endIcon?: ReactNode
  fullWidth?: boolean
}

export type CreatorDesktopButtonProps = CreatorDesktopOptions &
  (
    | ({ as?: 'button' } & Omit<ComponentPropsWithoutRef<'button'>, 'dangerouslySetInnerHTML'>)
    | ({ as: 'a'; href: string } & Omit<
        ComponentPropsWithoutRef<'a'>,
        'type' | 'dangerouslySetInnerHTML'
      >)
  )

type Name =
  | { 'aria-label': string; 'aria-labelledby'?: string }
  | { 'aria-label'?: string; 'aria-labelledby': string }

export type CreatorIconButtonProps = Omit<
  ComponentPropsWithoutRef<'button'>,
  'aria-label' | 'aria-labelledby' | 'dangerouslySetInnerHTML'
> &
  Name & {
    size?: 'small' | 'medium' | 'large'
    edge?: 'start' | 'end'
    tone?: 'default' | 'inherit' | 'primary'
  }

/** The compact icon action used in Creator Hub toolbars and panels. */
export const CreatorIconButton = forwardRef<HTMLButtonElement, CreatorIconButtonProps>(
  function CreatorIconButton(
    { size = 'medium', edge, tone = 'default', children, ...native },
    ref
  ) {
    return (
      <Button
        {...native}
        appearance="creator-desktop"
        creatorIcon={size}
        creatorEdge={edge}
        creatorIconTone={tone}
        ref={ref}
      >
        {typeof children === 'boolean' ? '' : (children ?? '')}
      </Button>
    )
  }
)

/** Projects and tools use these sizes and tones for the desktop and editor controls. */
export const CreatorDesktopButton = forwardRef<
  HTMLAnchorElement | HTMLButtonElement,
  CreatorDesktopButtonProps
>(function CreatorDesktopButton(props, ref) {
  if (props.as === 'a') {
    const { children, ...native } = props
    delete (native as Partial<typeof native>).as
    return (
      <Button {...native} appearance="creator-desktop" ref={ref as ForwardedRef<HTMLAnchorElement>}>
        {typeof children === 'boolean' ? '' : (children ?? '')}
      </Button>
    )
  }
  const { children, ...native } = props
  delete native.as
  return (
    <Button {...native} appearance="creator-desktop" ref={ref as ForwardedRef<HTMLButtonElement>}>
      {typeof children === 'boolean' ? '' : (children ?? '')}
    </Button>
  )
})

export type ButtonProps = NativeProps &
  Content & {
    /**
     * Button owns its content, so native HTML cannot replace it. Omit this key before spreading a
     * typed `ButtonHTMLAttributes` or `AnchorHTMLAttributes` object into Button.
     */
    dangerouslySetInnerHTML?: never
    children?: ReactNode
    label?: ReactNode
  } & (DefaultLook | CreatorLook | HudLook | HudControlLook | HudHeaderLook)

type HudProps<T = ButtonProps> = T extends { appearance: 'hud' } ? T : never
type DefaultProps<T = ButtonProps> = T extends { appearance: 'hud' } ? never : T

function hudLook(
  control: HudProps['control'],
  variant: HudProps['variant'],
  size: HudProps['size'],
  radius: HudProps['radius'],
  active: boolean
) {
  if (control === undefined)
    return {
      className: styles.hud,
      'data-variant': variant ?? 'primary',
      'data-size': size ?? 'md',
      'data-radius': radius
    }
  if (control === 'header' || control === 'headerPill')
    return { className: styles.hudHeader, 'data-shape': control === 'header' ? 'circle' : 'pill' }
  return {
    className: styles.hudControl,
    'data-shape': control,
    'data-variant': variant ?? 'ghost',
    'data-size': size ?? 'md',
    'data-active': active || undefined
  }
}

function HudButton({
  appearance,
  variant,
  size,
  radius,
  control,
  active = false,
  className,
  children,
  label,
  disabled = false,
  ...native
}: HudProps) {
  const look = hudLook(control, variant, size, radius, active)
  const common = {
    ...look,
    'data-button-appearance': appearance,
    className: [look.className, className].filter(Boolean).join(' ')
  }
  const toggle = control === 'square' || control === 'circle' || control === 'pill'
  const content = children === undefined ? label : children
  if (typeof native.href === 'string') {
    const { href, target, rel, onClick, ...anchor } = native
    return (
      <a
        {...anchor}
        {...common}
        dangerouslySetInnerHTML={undefined}
        href={disabled ? undefined : href}
        target={target}
        rel={secureRel(target, rel)}
        role={disabled ? (anchor.role ?? 'link') : anchor.role}
        aria-disabled={disabled || anchor['aria-disabled']}
        data-disabled={disabled || undefined}
        onClick={
          disabled ? (event: MouseEvent<HTMLAnchorElement>) => event.preventDefault() : onClick
        }
      >
        {content}
      </a>
    )
  }
  const { type = 'button', ...button } = native as ButtonHTMLAttributes<HTMLButtonElement> & {
    ref?: Ref<HTMLButtonElement>
  }
  return (
    <button
      aria-pressed={toggle ? active : undefined}
      {...button}
      {...common}
      dangerouslySetInnerHTML={undefined}
      type={type}
      disabled={disabled}
    >
      {content}
    </button>
  )
}

export function Button(props: ButtonProps) {
  if (props.appearance === 'hud') return <HudButton {...props} />
  return <DefaultButton {...props} />
}

function DefaultButton(props: DefaultProps) {
  const {
    appearance: kind = 'default',
    children,
    label,
    variant = 'primary',
    size = props.appearance === 'creator-desktop' || props.appearance === 'creator-web'
      ? 'md'
      : 'xl',
    tone,
    viewport = 'desktop',
    loading = false,
    leadingIcon,
    trailingIcon,
    startIcon,
    endIcon,
    iconOnly = false,
    round,
    iconSize,
    forceState,
    className,
    contentLayout = 'intrinsic',
    disabled = false,
    fullWidth = false,
    creatorIcon,
    creatorEdge,
    creatorIconTone,
    ...native
  } = props
  const layout = contentLayout === 'fill' ? 'fill' : 'intrinsic'
  const compact = iconOnly || variant === 'iconOnly'
  const unavailable =
    disabled || loading || native['aria-disabled'] === true || native['aria-disabled'] === 'true'
  const desktop = kind === 'creator-desktop'
  const web = kind === 'creator-web'
  const classes = [
    creatorIcon
      ? creators.iconAction
      : desktop
        ? creators.desktop
        : web
          ? creators.web
          : styles.root,
    className
  ]
    .filter(Boolean)
    .join(' ')
  const appearance =
    variant === 'tertiary'
      ? 'outline'
      : variant === 'quaternary'
        ? 'dark'
        : variant === 'iconOnly'
          ? 'primary'
          : variant
  const iconClass = desktop ? creators.icon : styles.icon
  const inner = children === undefined ? label : children
  const contents = (
    <>
      {(leadingIcon ?? startIcon) != null && (
        <span className={iconClass} aria-hidden="true">
          {leadingIcon ?? startIcon}
        </span>
      )}
      {desktop || web ? (
        inner
      ) : (
        <span className={styles.label} data-button-label>
          {inner}
        </span>
      )}
      {(trailingIcon ?? endIcon) != null && (
        <span className={iconClass} aria-hidden="true">
          {trailingIcon ?? endIcon}
        </span>
      )}
    </>
  )
  const content =
    desktop || web ? (
      loading ? (
        <span className={creators.spinner} data-testid="button-spinner" aria-hidden="true" />
      ) : (
        contents
      )
    ) : (
      <>
        <span
          className={styles.content}
          data-loading={loading || undefined}
          data-content-layout={compact ? 'intrinsic' : layout}
        >
          {contents}
        </span>
        {loading && <span className={styles.spinner} data-loading-indicator aria-hidden="true" />}
      </>
    )
  const common = {
    className: classes,
    'data-button-appearance': desktop || web ? kind : undefined,
    'data-full-width': fullWidth || undefined,
    'data-variant': appearance,
    'data-tone': creatorIconTone ?? tone,
    'data-size': creatorIcon ?? size,
    'data-edge': creatorEdge,
    'data-viewport': viewport,
    'data-icon-only': compact || undefined,
    'data-round': (compact && round) || undefined,
    'data-icon-size': (compact && iconSize) || undefined,
    'data-force-state': forceState,
    'aria-busy': loading || native['aria-busy'],
    'aria-disabled': unavailable || native['aria-disabled']
  }
  const guardClick =
    <T extends HTMLElement>(handler: ((event: MouseEvent<T>) => void) | undefined) =>
    (event: MouseEvent<T>) => {
      if (unavailable) {
        event.preventDefault()
        return
      }
      handler?.(event)
    }
  const guardKey =
    <T extends HTMLElement>(handler: ((event: KeyboardEvent<T>) => void) | undefined) =>
    (event: KeyboardEvent<T>) => {
      if (unavailable && (event.key === 'Enter' || event.key === ' ')) {
        event.preventDefault()
        return
      }
      handler?.(event)
    }
  if (typeof native.href === 'string') {
    const { href, target, rel, onClick, onAuxClick, onKeyDown, ...anchor } = native
    return (
      <a
        {...anchor}
        {...common}
        dangerouslySetInnerHTML={undefined}
        href={unavailable ? undefined : href}
        target={target}
        rel={secureRel(target, rel)}
        role={unavailable ? (anchor.role ?? 'link') : anchor.role}
        tabIndex={disabled ? -1 : unavailable ? (anchor.tabIndex ?? 0) : anchor.tabIndex}
        onClick={guardClick(onClick)}
        onAuxClick={guardClick(onAuxClick)}
        onKeyDown={guardKey(onKeyDown)}
      >
        {content}
      </a>
    )
  }
  const {
    type = 'button',
    onClick,
    onAuxClick,
    onKeyDown,
    ...button
  } = native as ButtonHTMLAttributes<HTMLButtonElement> & { ref?: Ref<HTMLButtonElement> }
  return (
    <button
      {...button}
      {...common}
      dangerouslySetInnerHTML={undefined}
      type={type}
      disabled={disabled || (web && loading)}
      onClick={guardClick(onClick)}
      onAuxClick={guardClick(onAuxClick)}
      onKeyDown={guardKey(onKeyDown)}
    >
      {content}
    </button>
  )
}
