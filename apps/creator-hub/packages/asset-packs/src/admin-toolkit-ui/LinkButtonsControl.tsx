import { type IEngine } from '@dcl/ecs';
// oxlint-disable-next-line no-unused-vars -- ReactEcs is the JSX factory
import ReactEcs, { Label, UiEntity } from '@dcl/react-ecs';
import { getComponents, type LinkButton } from '../definitions';
import { type State } from './types';
import { COLORS, RADIUS, SPACING, TYPE } from './theme';
import { PillButton, ActionLink } from './Controls';
import { Divider, FieldLabel, Icon, SectionHeader, TextField } from './Primitives';
import { type IconName } from './icons';
import { getAdminMessageBus } from './admin-message-bus';
import { isValidLinkUrl, MAX_LINK_NAME_LENGTH, MAX_LINKS, newLinkId } from './link-buttons';
import { setLinkDraftName, setLinkDraftUrl, startEditLink, cancelEditLink } from './actions';

const URL_PREVIEW_LENGTH = 34;

function urlPreview(url: string) {
  const bare = url.replace(/^https?:\/\//i, '');
  return bare.length > URL_PREVIEW_LENGTH ? `${bare.slice(0, URL_PREVIEW_LENGTH - 1)}…` : bare;
}

export function LinkButtonsControl({ engine, state }: { engine: IEngine; state: State }) {
  const { LinkButtons } = getComponents(engine);
  const links = LinkButtons.getOrNull(state.adminToolkitUiEntity)?.links ?? [];
  const reported = getAdminMessageBus().reportedLinkButtons();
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
        key={`link-form-${state.linkButtonsControl.formKey}`}
        state={state}
        links={links}
        full={links.length + reported.length >= MAX_LINKS}
      />

      {reported.length > 0 && (
        <UiEntity uiTransform={{ width: '100%', flexDirection: 'column' }}>
          <Divider uiTransform={{ margin: { top: SPACING.xxl, bottom: SPACING.xxl } }} />
          <SectionHeader
            title="Already in the scene"
            right={
              <PillButton
                id="link_buttons_control_keep"
                label="Keep"
                variant="outlined"
                uiTransform={{ height: 30 }}
                onClick={() => getAdminMessageBus().emitKeepLinkButtons(reported)}
              />
            }
          />
          <Label
            value="Players have these links. Check them, then keep them to edit or hide them."
            fontSize={TYPE.small}
            color={COLORS.textSecondary}
            textAlign="middle-left"
            uiTransform={{ width: '100%', margin: { top: SPACING.xs } }}
          />
          {reported.map(link => (
            <LinkRow
              key={link.id}
              link={link}
            />
          ))}
        </UiEntity>
      )}

      {links.length > 0 && (
        <UiEntity uiTransform={{ width: '100%', flexDirection: 'column' }}>
          <Divider uiTransform={{ margin: { top: SPACING.xxl, bottom: SPACING.xxl } }} />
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
              link={link}
              active={state.linkButtonsControl.editingId === link.id}
              editable
            />
          ))}
        </UiEntity>
      )}
    </UiEntity>
  );
}

function LinkForm({
  state,
  links,
  full,
}: {
  key?: string;
  state: State;
  links: readonly LinkButton[];
  full: boolean;
}) {
  const { draftName, draftUrl, editingId } = state.linkButtonsControl;
  // Another admin can remove the link while this one edits it: the text then makes a new link.
  const editing = links.find(link => link.id === editingId);
  const urlInvalid = draftUrl.trim().length > 0 && !isValidLinkUrl(draftUrl);
  const blocked = full && !editing;
  const canSubmit = draftName.trim().length > 0 && isValidLinkUrl(draftUrl) && !blocked;

  const handleSubmit = () => {
    const posted = getAdminMessageBus().emitSetLinkButton({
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
          value={`${draftName.length} / ${MAX_LINK_NAME_LENGTH}`}
          fontSize={TYPE.label}
          color={COLORS.textSecondary}
        />
      </UiEntity>
      <TextField
        value={draftName}
        onChange={setLinkDraftName}
        placeholder="e.g. Slido"
        uiTransform={{ width: '100%', margin: { bottom: SPACING.xl } }}
      />

      <FieldLabel text="URL" />
      <TextField
        value={draftUrl}
        onChange={setLinkDraftUrl}
        placeholder="https://…"
        invalid={urlInvalid}
        uiTransform={{ width: '100%' }}
      />
      {(urlInvalid || blocked) && (
        <Label
          value={
            blocked
              ? `You have ${MAX_LINKS} links, the most a scene can show. Remove one to add another.`
              : 'Enter a full link, like https://example.com'
          }
          fontSize={TYPE.small}
          color={blocked ? COLORS.textSecondary : COLORS.danger}
          textAlign="middle-left"
          uiTransform={{ width: '100%', margin: { top: SPACING.sm } }}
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
          <ActionLink
            label="Cancel"
            iconName="arrowL"
            color={COLORS.textSecondary}
            onClick={cancelEditLink}
          />
        ) : (
          <UiEntity uiTransform={{ width: 1 }} />
        )}
        <PillButton
          id="link_buttons_control_submit"
          label={editing ? 'Save' : 'Add'}
          iconName={editing ? undefined : 'plus'}
          variant="filled"
          disabled={!canSubmit}
          onClick={handleSubmit}
        />
      </UiEntity>
    </UiEntity>
  );
}

function RowAction({ name, onClick }: { name: IconName; onClick: () => void }) {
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
      <Icon
        name={name}
        size={16}
        color={COLORS.textSecondary}
      />
    </UiEntity>
  );
}

function LinkRow({
  link,
  active = false,
  editable = false,
}: {
  key?: string;
  link: LinkButton;
  active?: boolean;
  editable?: boolean;
}) {
  const bus = getAdminMessageBus();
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
          onClick={() => bus.emitSetLinkButton({ ...link, hidden: !link.hidden })}
        />
      )}
      <RowAction
        name="trash"
        onClick={() => {
          bus.emitRemoveLinkButton(link.id);
          if (active) cancelEditLink();
        }}
      />
    </UiEntity>
  );
}
