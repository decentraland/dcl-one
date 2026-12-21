/** @jsx ReactEcs.createElement */
import ReactEcs, { Input, Label, UiEntity } from '@dcl/sdk/react-ecs';
import {
  COLORS,
  RADIUS,
  SPACING,
  TYPE,
  Divider,
  FieldLabel,
} from '@dcl/asset-packs/dist/admin-toolkit-ui/panel-api';
import { openAdminList, openBanList } from '@dcl/asset-packs/dist/admin-toolkit-ui/actions';
import { PillButton } from './controls';
import { addAdmin, banUser, parseTarget, refreshBans, type SceneAdmin } from './moderation';

// The admin panel's moderation tab: add admins, ban users, and open the admin and ban lists.

/** The "Banned users can / can't" rules card. */
function BanRulesCard() {
  return (
    <UiEntity
      uiTransform={{
        flexDirection: 'column',
        width: '100%',
        borderRadius: RADIUS.md,
        padding: SPACING.lg,
      }}
      uiBackground={{ color: COLORS.surface }}
    >
      <UiEntity uiTransform={{ width: '100%', margin: { bottom: SPACING.md } }}>
        <BanRule
          label="Can't"
          tone="danger"
          text="See your scene, send messages in Nearby chat, or be seen by other users."
        />
      </UiEntity>
      <BanRule
        label="Can still"
        tone="success"
        text="See other users and read messages in Nearby chat."
      />
    </UiEntity>
  );
}

function BanRule({
  label,
  tone,
  text,
}: {
  label: string;
  tone: 'danger' | 'success';
  text: string;
}) {
  const color = tone === 'danger' ? COLORS.danger : COLORS.success;
  const bg = tone === 'danger' ? COLORS.dangerOverlay : COLORS.successBg;
  return (
    <UiEntity uiTransform={{ flexDirection: 'row', alignItems: 'flex-start', width: '100%' }}>
      <UiEntity
        uiTransform={{
          width: 62,
          borderRadius: 6,
          alignItems: 'center',
          justifyContent: 'center',
          padding: { top: 2, bottom: 2 },
          margin: { right: SPACING.md },
          flexShrink: 0,
        }}
        uiBackground={{ color: bg }}
      >
        <Label
          value={`<b>${label}</b>`}
          fontSize={TYPE.small}
          color={color}
        />
      </UiEntity>
      <UiEntity
        uiTransform={{ flexGrow: 1, flexBasis: 0 }}
        uiText={{
          value: text,
          fontSize: TYPE.label,
          color: COLORS.textSecondary,
          textAlign: 'top-left',
          textWrap: 'wrap',
        }}
      />
    </UiEntity>
  );
}

type Permission = 'admin' | 'ban';

/**
 * A NAME or address field with its Add or Ban button. Under it, what came of the last request: the
 * reason it was refused, in red, or what was done, in green.
 */
function AddUserInput({
  type,
  sceneAdmins,
}: {
  type: Permission;
  sceneAdmins: readonly SceneAdmin[];
}) {
  const [message, setMessage] = ReactEcs.useState<{ ok: boolean; text: string } | undefined>(
    undefined,
  );
  const [loading, setLoading] = ReactEcs.useState(false);
  const [inputValue, setInputValue] = ReactEcs.useState('');
  const isAdminType = type === 'admin';
  const refused = !!message && !message.ok;

  const handleSubmit = async () => {
    if (loading) return;
    const parsed = parseTarget(inputValue);
    if ('error' in parsed) {
      setMessage({ ok: false, text: parsed.error });
      return;
    }
    setLoading(true);
    const outcome = await (isAdminType ? addAdmin : banUser)(sceneAdmins, parsed.target);
    setMessage({ ok: outcome.ok, text: outcome.message });
    if (outcome.ok) setInputValue('');
    setLoading(false);
  };

  return (
    <UiEntity uiTransform={{ flexDirection: 'column', width: '100%' }}>
      <FieldLabel text={isAdminType ? 'Add an admin' : 'Ban a user'} />
      <UiEntity uiTransform={{ flexDirection: 'row', alignItems: 'center', width: '100%' }}>
        <Input
          onChange={value => {
            setMessage(undefined);
            setInputValue(value);
          }}
          value={inputValue}
          fontSize={TYPE.body}
          placeholder="Name or wallet address"
          placeholderColor={COLORS.inputPlaceholder}
          color={COLORS.inputText}
          uiBackground={{ color: COLORS.inputBackground }}
          uiTransform={{
            flexGrow: 1,
            flexBasis: 0,
            minWidth: 0,
            height: 40,
            borderRadius: RADIUS.md,
            borderWidth: 1,
            borderColor: refused ? COLORS.danger : COLORS.inputBorder,
            margin: { right: SPACING.md },
          }}
        />
        <PillButton
          id={isAdminType ? 'moderation_control_add_admin' : 'moderation_control_ban_user'}
          label={isAdminType ? 'Add' : 'Ban'}
          iconName={isAdminType ? 'plus' : 'ban'}
          variant="filled"
          disabled={loading}
          uiTransform={{ flexShrink: 0 }}
          onClick={handleSubmit}
        />
      </UiEntity>
      {message && (
        <Label
          value={message.text}
          fontSize={TYPE.small}
          color={message.ok ? COLORS.success : COLORS.danger}
          // Every message fits on one line. A wrapping label takes no height in the Unity
          // explorer's layout, and would cover the button under it.
          uiTransform={{ margin: { top: SPACING.sm }, maxWidth: '100%' }}
        />
      )}
    </UiEntity>
  );
}

export function ModerationControl({ sceneAdmins }: { sceneAdmins: readonly SceneAdmin[] }) {
  return (
    <UiEntity uiTransform={{ flexDirection: 'column', width: '100%', padding: SPACING.xxl }}>
      <Label
        value="<b>Permissions and moderation</b>"
        fontSize={TYPE.title}
        color={COLORS.textPrimary}
        uiTransform={{ margin: { bottom: SPACING.xl } }}
      />

      <AddUserInput
        type="admin"
        sceneAdmins={sceneAdmins}
      />
      <UiEntity uiTransform={{ margin: { top: SPACING.xl }, alignSelf: 'flex-start' }}>
        <PillButton
          id="moderation_control_admin_list"
          label="View admin list"
          iconName="shield"
          variant="outlined"
          onClick={() => openAdminList()}
        />
      </UiEntity>

      <Divider uiTransform={{ margin: { top: SPACING.xl, bottom: SPACING.xl } }} />

      <Label
        value="<b>Ban users</b>"
        fontSize={TYPE.body}
        color={COLORS.textPrimary}
        uiTransform={{ margin: { bottom: SPACING.lg } }}
      />
      <BanRulesCard />

      <UiEntity uiTransform={{ margin: { top: SPACING.xl }, width: '100%' }}>
        <AddUserInput
          type="ban"
          sceneAdmins={sceneAdmins}
        />
      </UiEntity>
      <UiEntity uiTransform={{ margin: { top: SPACING.xl }, alignSelf: 'flex-start' }}>
        <PillButton
          id="moderation_control_ban_list"
          label="View ban list"
          iconName="ban"
          variant="outlined"
          onClick={async () => {
            await refreshBans();
            openBanList();
          }}
        />
      </UiEntity>
    </UiEntity>
  );
}
