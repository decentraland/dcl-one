/** @jsx ReactEcs.createElement */
import ReactEcs, {
  Input,
  Label,
  UiEntity,
  type ReactEcs as Ui,
  type UiTransformProps,
} from '@dcl/sdk/react-ecs';
import type { Color4 } from '@dcl/sdk/math';
import { isMobile } from '@dcl/sdk/platform';
import { openExternalUrl } from '~system/RestrictedActions';
import {
  COLORS,
  RADIUS,
  SPACING,
  TYPE,
  getContentUrl,
  state,
} from '@dcl/asset-packs/dist/admin-toolkit-ui/panel-api';
import {
  type LinkButton,
  type LinkSync,
  isValidLinkUrl,
  linkName,
  MAX_LINK_NAME_LENGTH,
  MAX_LINKS,
  newLinkId,
} from './links';

// The link buttons' admin tab and the row of buttons every player sees. They use only the admin
// panel's theme and state from @dcl/asset-packs; the controls are drawn here.

const EDGE_MARGIN = 16;
// Below the button that opens the admin panel, which on a phone is at the top of the same area.
const MOBILE_ADMIN_TOP = 78;
const URL_PREVIEW_LENGTH = 34;
const HOVER_RING_GAP = 3;
type UiChildren = Ui.JSX.ReactNode;

function iconUrl(name: string) {
  return `${getContentUrl()}/admin_toolkit/assets/icons/reskin/${name}.png`;
}

// ── The fields of the admin's form ─────────────────────────────────────────────

const form = {
  draftName: '',
  draftUrl: '',
  editingId: undefined as string | undefined,
  // Changes when the code, not the admin, fills the fields: they are mounted again to show it.
  // react-ecs leaves out an input's value that equals the last one the explorer reported.
  formKey: 0,
};

function fillForm(editingId: string | undefined, draftName: string, draftUrl: string) {
  Object.assign(form, { editingId, draftName, draftUrl, formKey: form.formKey + 1 });
}

export function startEditLink(id: string, name: string, url: string): void {
  fillForm(id, name, url);
}

export function cancelEditLink(): void {
  fillForm(undefined, '', '');
}

export function linkForm(): Readonly<typeof form> {
  return form;
}

// ── Controls ───────────────────────────────────────────────────────────────────

function Glyph({
  name,
  size,
  color,
  uiTransform,
}: {
  name: string;
  size: number;
  color: Color4;
  uiTransform?: UiTransformProps;
}) {
  return (
    <UiEntity
      uiTransform={{ width: size, height: size, flexShrink: 0, ...uiTransform }}
      uiBackground={{ textureMode: 'stretch', color, texture: { src: iconUrl(name) } }}
    />
  );
}

const hovered = new Set<string>();

// A button with the admin panel's white hover ring.
function Pressable({
  id,
  disabled = false,
  onPress,
  color,
  uiTransform,
  children,
}: {
  key?: string;
  id: string;
  disabled?: boolean;
  onPress: () => void;
  color: Color4;
  uiTransform: UiTransformProps;
  children?: UiChildren;
}) {
  const hover = !disabled && hovered.has(id);
  const radius = typeof uiTransform.borderRadius === 'number' ? uiTransform.borderRadius : 0;
  return (
    <UiEntity
      uiTransform={{ alignItems: 'center', justifyContent: 'center', ...uiTransform }}
      uiBackground={{ color }}
      onMouseDown={() => {
        if (!disabled) onPress();
      }}
      onMouseEnter={() => hovered.add(id)}
      onMouseLeave={() => hovered.delete(id)}
    >
      {children}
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

function PillButton({
  id,
  label,
  icon,
  filled = false,
  disabled = false,
  onClick,
  uiTransform,
}: {
  id: string;
  label: string;
  icon?: string;
  filled?: boolean;
  disabled?: boolean;
  onClick: () => void;
  uiTransform?: UiTransformProps;
}) {
  const color = disabled ? COLORS.textDisabled : filled ? COLORS.white : COLORS.textTertiary;
  return (
    <Pressable
      id={id}
      disabled={disabled}
      onPress={onClick}
      color={!filled ? COLORS.transparent : disabled ? COLORS.disabledBackground : COLORS.primary}
      uiTransform={{
        height: 40,
        flexDirection: 'row',
        borderRadius: RADIUS.md,
        borderWidth: 2,
        borderColor: filled ? COLORS.transparent : COLORS.border,
        padding: { left: 16, right: 16 },
        ...uiTransform,
      }}
    >
      {icon && (
        <Glyph
          name={icon}
          size={15}
          color={color}
          uiTransform={{ margin: { right: SPACING.sm } }}
        />
      )}
      <Label
        value={`<b>${label}</b>`}
        fontSize={TYPE.body}
        color={color}
      />
    </Pressable>
  );
}

// A one-line text input. The Bevy explorer draws an input's text at the top left of the input's
// box, so the box is one line high and this frame centres it.
function TextField({
  value,
  placeholder,
  onChange,
  invalid = false,
}: {
  value: string;
  placeholder: string;
  onChange: (value: string) => void;
  invalid?: boolean;
}) {
  return (
    <UiEntity
      uiTransform={{
        width: '100%',
        height: 40,
        flexDirection: 'row',
        alignItems: 'center',
        borderRadius: RADIUS.md,
        borderWidth: 1,
        borderColor: invalid ? COLORS.danger : COLORS.inputBorder,
        padding: { left: SPACING.xl, right: SPACING.xl },
      }}
      uiBackground={{ color: COLORS.inputBackground }}
    >
      <Input
        onChange={onChange}
        value={value}
        fontSize={TYPE.body}
        textAlign="middle-left"
        placeholder={placeholder}
        placeholderColor={COLORS.inputPlaceholder}
        color={COLORS.inputText}
        uiBackground={{ color: COLORS.transparent }}
        uiTransform={{ width: '100%', height: TYPE.body * 1.5 }}
      />
    </UiEntity>
  );
}

function Note({ text, color }: { text: string; color: Color4 }) {
  return (
    <Label
      value={text}
      fontSize={TYPE.small}
      color={color}
      textAlign="middle-left"
      uiTransform={{ width: '100%', margin: { top: SPACING.sm } }}
    />
  );
}

function Divider() {
  return (
    <UiEntity
      uiTransform={{ width: '100%', height: 1, margin: { top: SPACING.xxl, bottom: SPACING.xxl } }}
      uiBackground={{ color: COLORS.divider }}
    />
  );
}

function SectionHeader({ title, right }: { title: string; right: UiChildren }) {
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

// ── The admin panel's tab ──────────────────────────────────────────────────────

/** The link icon in the admin panel's header, styled like the other tabs. */
export function LinkButtonsTab({ active, onClick }: { active: boolean; onClick: () => void }) {
  return (
    <UiEntity
      uiTransform={{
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
      <Glyph
        name="link"
        size={17}
        color={active ? COLORS.white : COLORS.textSecondary}
      />
    </UiEntity>
  );
}

export function LinkButtonsControl({ sync }: { sync: LinkSync }) {
  const links = sync.links();
  const reported = sync.reported();
  const visible = links.filter(link => !link.hidden).length;

  return (
    <UiEntity uiTransform={{ flexDirection: 'column', width: '100%', padding: SPACING.xxl }}>
      <Label
        value="<b>Link buttons</b>"
        fontSize={TYPE.title}
        color={COLORS.textPrimary}
        uiTransform={{ margin: { bottom: SPACING.xl } }}
      />

      <LinkForm
        key={`link-form-${form.formKey}`}
        sync={sync}
        links={links}
        full={links.length + reported.length >= MAX_LINKS}
      />

      {reported.length > 0 && (
        <UiEntity uiTransform={{ width: '100%', flexDirection: 'column' }}>
          <Divider />
          <SectionHeader
            title="Already in the scene"
            right={
              <PillButton
                id="link_buttons_control_keep"
                label="Keep"
                uiTransform={{ height: 30 }}
                onClick={() => sync.keep(reported)}
              />
            }
          />
          <Note
            text="Players have these links. Check them, then keep them to edit or hide them."
            color={COLORS.textSecondary}
          />
          {reported.map(link => (
            <LinkRow
              key={link.id}
              sync={sync}
              link={link}
            />
          ))}
        </UiEntity>
      )}

      {links.length > 0 && (
        <UiEntity uiTransform={{ width: '100%', flexDirection: 'column' }}>
          <Divider />
          <SectionHeader
            title="Your buttons"
            right={
              <Label
                value={`${visible} of ${links.length} showing`}
                fontSize={TYPE.label}
                color={COLORS.textSecondary}
              />
            }
          />
          {links.map(link => (
            <LinkRow
              key={link.id}
              sync={sync}
              link={link}
              active={form.editingId === link.id}
              editable
            />
          ))}
        </UiEntity>
      )}
    </UiEntity>
  );
}

function LinkForm({
  sync,
  links,
  full,
}: {
  key?: string;
  sync: LinkSync;
  links: readonly LinkButton[];
  full: boolean;
}) {
  const { draftName, draftUrl, editingId } = form;
  // Another admin can remove the link while this one edits it: the text then makes a new link.
  const editing = links.find(link => link.id === editingId);
  const nameLength = draftName.trim().length;
  const nameTooLong = nameLength > MAX_LINK_NAME_LENGTH;
  const urlInvalid = draftUrl.trim().length > 0 && !isValidLinkUrl(draftUrl);
  const blocked = full && !editing;
  const canSubmit = !!linkName(draftName) && !nameTooLong && isValidLinkUrl(draftUrl) && !blocked;

  const submit = () => {
    const posted = sync.post({
      id: editing?.id ?? newLinkId(),
      name: draftName,
      url: draftUrl,
      hidden: editing?.hidden ?? false,
    });
    if (posted) cancelEditLink();
  };

  return (
    <UiEntity uiTransform={{ width: '100%', flexDirection: 'column' }}>
      <UiEntity
        uiTransform={{
          width: '100%',
          flexDirection: 'row',
          justifyContent: 'space-between',
          margin: { bottom: SPACING.sm },
        }}
      >
        <Label
          value="Name"
          fontSize={TYPE.label}
          color={COLORS.textSecondary}
        />
        <Label
          value={`${nameLength} / ${MAX_LINK_NAME_LENGTH}`}
          fontSize={TYPE.label}
          color={nameTooLong ? COLORS.danger : COLORS.textSecondary}
        />
      </UiEntity>
      <TextField
        value={draftName}
        onChange={value => (form.draftName = value)}
        placeholder="e.g. Slido"
        invalid={nameTooLong}
      />
      {nameTooLong && (
        <Note
          text={`Use ${MAX_LINK_NAME_LENGTH} characters or fewer.`}
          color={COLORS.danger}
        />
      )}

      <Label
        value="URL"
        fontSize={TYPE.label}
        color={COLORS.textSecondary}
        uiTransform={{ margin: { top: SPACING.xl, bottom: SPACING.sm } }}
      />
      <TextField
        value={draftUrl}
        onChange={value => (form.draftUrl = value)}
        placeholder="https://…"
        invalid={urlInvalid}
      />
      {(urlInvalid || blocked) && (
        <Note
          text={
            blocked
              ? `The scene has ${MAX_LINKS} links, the most it can show. Remove one to add another.`
              : 'Enter a full link, like https://example.com'
          }
          color={blocked ? COLORS.textSecondary : COLORS.danger}
        />
      )}

      <UiEntity
        uiTransform={{
          width: '100%',
          flexDirection: 'row',
          alignItems: 'center',
          justifyContent: 'space-between',
          margin: { top: SPACING.xl },
        }}
      >
        {editing ? (
          <UiEntity
            uiTransform={{ flexDirection: 'row', alignItems: 'center', height: 40 }}
            uiBackground={{ color: COLORS.transparent }}
            onMouseDown={cancelEditLink}
          >
            <Glyph
              name="arrowL"
              size={14}
              color={COLORS.textSecondary}
              uiTransform={{ margin: { right: SPACING.sm } }}
            />
            <Label
              value="<b>Cancel</b>"
              fontSize={TYPE.body}
              color={COLORS.textSecondary}
            />
          </UiEntity>
        ) : (
          <UiEntity uiTransform={{ width: 1 }} />
        )}
        <PillButton
          id="link_buttons_control_submit"
          label={editing ? 'Save' : 'Add'}
          icon={editing ? undefined : 'plus'}
          filled
          disabled={!canSubmit}
          onClick={submit}
        />
      </UiEntity>
    </UiEntity>
  );
}

function RowAction({ name, onClick }: { name: string; onClick: () => void }) {
  return (
    <UiEntity
      uiTransform={{
        width: 32,
        height: 32,
        flexShrink: 0,
        alignItems: 'center',
        justifyContent: 'center',
      }}
      // A background (even transparent) is required for the element to be
      // hit-tested; without it the onMouseDown never fires.
      uiBackground={{ color: COLORS.transparent }}
      onMouseDown={onClick}
    >
      <Glyph
        name={name}
        size={16}
        color={COLORS.textSecondary}
      />
    </UiEntity>
  );
}

function urlPreview(url: string) {
  const bare = url.replace(/^https?:\/\//i, '');
  return bare.length > URL_PREVIEW_LENGTH ? `${bare.slice(0, URL_PREVIEW_LENGTH - 1)}…` : bare;
}

function LinkRow({
  sync,
  link,
  active = false,
  editable = false,
}: {
  key?: string;
  sync: LinkSync;
  link: LinkButton;
  active?: boolean;
  editable?: boolean;
}) {
  return (
    <UiEntity
      uiTransform={{
        width: '100%',
        flexDirection: 'row',
        alignItems: 'center',
        borderRadius: RADIUS.lg,
        borderWidth: 1,
        borderColor: active ? COLORS.primary : COLORS.border,
        padding: { left: SPACING.xl, right: SPACING.sm, top: SPACING.xs, bottom: SPACING.xs },
        margin: { top: SPACING.md },
      }}
      uiBackground={{ color: COLORS.surface }}
    >
      <UiEntity
        uiTransform={{
          flexGrow: 1,
          flexBasis: 0,
          minWidth: 0,
          flexDirection: 'column',
          alignItems: 'flex-start',
        }}
      >
        <Label
          value={`<b>${link.name}</b>`}
          fontSize={TYPE.body}
          color={link.hidden ? COLORS.textSecondary : COLORS.textPrimary}
        />
        <Label
          value={urlPreview(link.url)}
          fontSize={TYPE.small}
          color={COLORS.textSecondary}
        />
      </UiEntity>
      {editable && (
        <RowAction
          name="edit"
          onClick={() => startEditLink(link.id, link.name, link.url)}
        />
      )}
      {editable && (
        <RowAction
          name={link.hidden ? 'eyeoff' : 'eye'}
          onClick={() => sync.post({ ...link, hidden: !link.hidden })}
        />
      )}
      <RowAction
        name="trash"
        onClick={() => {
          sync.remove(link.id);
          if (active) cancelEditLink();
        }}
      />
    </UiEntity>
  );
}

// ── The buttons every player sees ──────────────────────────────────────────────

// Pinned top-centre, in the middle half of the screen: on a phone the outer quarters hold the
// explorer's own controls, and the open admin panel covers the middle, so the links hide behind it.
export function LinkButtons({ sync, isAdmin }: { sync: LinkSync; isAdmin: boolean }) {
  const mobile = isMobile();
  const links = sync.links().filter(link => !link.hidden);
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
        <Pressable
          key={link.id}
          id={`link_button_${link.id}`}
          onPress={() => void openExternalUrl({ url: link.url })}
          color={COLORS.panel}
          uiTransform={{
            height: mobile ? 36 : 48,
            flexDirection: 'row',
            flexShrink: 0,
            borderRadius: mobile ? RADIUS.md : RADIUS.lg,
            borderWidth: 1,
            borderColor: COLORS.border,
            padding: mobile
              ? { left: SPACING.lg, right: SPACING.lg }
              : { left: SPACING.xxl, right: SPACING.xxl },
            margin: mobile
              ? { left: SPACING.xxs, right: SPACING.xxs, bottom: SPACING.sm }
              : { left: SPACING.sm, right: SPACING.sm, bottom: SPACING.lg },
          }}
        >
          <Glyph
            name="link"
            size={mobile ? 14 : 18}
            color={COLORS.primary}
            uiTransform={{ margin: { right: mobile ? SPACING.sm : SPACING.md } }}
          />
          <Label
            value={`<b>${link.name}</b>`}
            fontSize={mobile ? TYPE.label : TYPE.title}
            color={COLORS.textOnPrimary}
          />
        </Pressable>
      ))}
    </UiEntity>
  );
}
