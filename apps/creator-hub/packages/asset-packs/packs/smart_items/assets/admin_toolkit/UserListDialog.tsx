/** @jsx ReactEcs.createElement */
import ReactEcs, { Label, UiEntity } from '@dcl/sdk/react-ecs';
import { Color4 } from '@dcl/sdk/math';
import type { IEngine } from '@dcl/sdk/ecs';
import { COLORS, RADIUS, TYPE, state } from '@dcl/asset-packs/dist/admin-toolkit-ui/panel-api';
import {
  cancelRemoveAdmin,
  closeAdminList,
  closeBanList,
  confirmRemoveAdmin,
  setUnbanMessage,
} from '@dcl/asset-packs/dist/admin-toolkit-ui/actions';
import { Button, Dialog, ErrorLine, LoadingDots, assetUrl } from './controls';
import { clearInterval, setInterval } from './video';
import { removeAdmin, unbanUser, type BannedUser, type SceneAdmin } from './moderation';

// The moderation tab's two lists, in a dialog: the scene's admins, who an admin can remove, and the
// users banned from it, who an admin can unban.

export type UserListType = 'admin' | 'ban';

const USERS_PER_PAGE = 5;
// How long "… has been unbanned" stays up.
const UNBAN_MESSAGE_MS = 3000;

const ICONS = {
  get verified() {
    return assetUrl('icons/admin-panel-verified-user.png');
  },
  get person() {
    return assetUrl('icons/person-outline.png');
  },
  get ban() {
    return assetUrl('icons/ban.png');
  },
  get back() {
    return assetUrl('icons/chevron-back.png');
  },
  get next() {
    return assetUrl('icons/chevron-forward.png');
  },
};

type User = SceneAdmin | BannedUser;

const addressOf = (user: User) => ('address' in user ? user.address : user.bannedAddress);
const removable = (user: User) => ('canBeRemoved' in user ? user.canBeRemoved !== false : true);
const pageColor = (disabled: boolean) => (disabled ? COLORS.textDisabled : COLORS.textPrimary);

function counterText(type: UserListType, count: number) {
  const noun = type === 'admin' ? 'admin' : 'user';
  return `(${count} ${noun}${count === 1 ? '' : 's'})`;
}

function roleLabel(user: User) {
  if (!('role' in user) || (user.role !== 'owner' && user.role !== 'operator')) return undefined;
  return user.role.charAt(0).toUpperCase() + user.role.slice(1);
}

function UserRow({
  user,
  index,
  type,
  onRemove,
}: {
  key?: string;
  user: User;
  index: number;
  type: UserListType;
  onRemove: (user: User) => void;
}) {
  const role = roleLabel(user);
  return (
    <UiEntity uiTransform={{ flexDirection: 'column' }}>
      <UiEntity
        uiTransform={{
          flexDirection: 'row',
          justifyContent: 'space-between',
          alignItems: 'center',
          height: 48,
          padding: { left: 8, right: 8 },
          margin: { top: 4, bottom: 4 },
        }}
      >
        <UiEntity uiTransform={{ height: '100%', justifyContent: 'center' }}>
          <UiEntity
            uiTransform={{ alignItems: 'center', justifyContent: 'center', margin: { right: 10 } }}
          >
            <UiEntity
              uiTransform={{ width: 28, height: 28 }}
              uiBackground={{ textureMode: 'stretch', texture: { src: ICONS.person } }}
            />
          </UiEntity>
          <UiEntity uiTransform={{ flexDirection: 'column', justifyContent: 'center' }}>
            {user.name && (
              <UiEntity uiTransform={{ alignItems: 'center' }}>
                <Label
                  value={`<b>${user.name}</b>`}
                  fontSize={14}
                  color={COLORS.textPrimary}
                />
                {!user.name.includes('#') && (
                  <UiEntity
                    uiTransform={{ width: 14, height: 14 }}
                    uiBackground={{
                      textureMode: 'stretch',
                      texture: { src: ICONS.verified },
                      color: Color4.White(),
                    }}
                  />
                )}
                {role && (
                  <UiEntity
                    uiTransform={{
                      alignItems: 'center',
                      justifyContent: 'center',
                      width: 'auto',
                      height: 20,
                      padding: { left: 4 },
                      margin: { left: 8 },
                      borderRadius: 4,
                    }}
                    uiBackground={{ color: COLORS.border }}
                  >
                    <Label
                      value={`<b>${role}</b>`}
                      fontSize={12}
                      color={COLORS.black}
                    />
                  </UiEntity>
                )}
              </UiEntity>
            )}
            <Label
              fontSize={user.name ? 12 : 14}
              value={addressOf(user)}
              color={user.name ? COLORS.textSecondary : COLORS.textPrimary}
            />
          </UiEntity>
        </UiEntity>
        {(type === 'ban' || removable(user)) && (
          <Button
            id={`${type}-action-${index}`}
            value={type === 'admin' ? '<b>Remove</b>' : '<b>Unban</b>'}
            variant="text"
            fontSize={14}
            color={COLORS.danger}
            labelTransform={{ margin: { left: 10, right: 10 } }}
            onMouseDown={() => onRemove(user)}
          />
        )}
      </UiEntity>
      <UiEntity
        uiTransform={{ width: '100%', height: 1 }}
        uiBackground={{ color: COLORS.divider }}
      />
    </UiEntity>
  );
}

/** The admin list or the ban list, five users a page. */
export function ModalUserList({
  users,
  engine,
  type,
}: {
  users: readonly User[];
  engine: IEngine;
  type: UserListType;
}) {
  const [page, setPage] = ReactEcs.useState(1);
  const pages = Math.ceil(users.length / USERS_PER_PAGE);

  ReactEcs.useEffect(() => {
    if (!state.moderationControl.unbanMessage) return;
    let shownFor = 0;
    const timer = setInterval(
      engine,
      () => {
        shownFor += 100;
        if (shownFor >= UNBAN_MESSAGE_MS) setUnbanMessage(undefined);
      },
      100,
    );
    return () => clearInterval(engine, timer);
  }, [state.moderationControl.unbanMessage]);

  const adminToRemove = state.moderationControl.adminToRemove;
  if (adminToRemove) {
    return (
      <RemoveAdminConfirmation
        admin={adminToRemove}
        engine={engine}
      />
    );
  }

  const onRemove = async (user: User) => {
    if ('address' in user) {
      confirmRemoveAdmin(user);
      return;
    }
    const unbanned = await unbanUser(user.bannedAddress);
    setUnbanMessage(
      unbanned
        ? `${user.name || user.bannedAddress} has been unbanned from your scene`
        : 'We were unable to unban this user',
    );
  };

  const start = (page - 1) * USERS_PER_PAGE;
  const pageUsers = users.slice(start, start + USERS_PER_PAGE);

  return (
    <Dialog
      id={`${type}-list`}
      title={type === 'admin' ? 'ADMIN LIST' : 'SCENE BAN LIST'}
      titleFontSize={20}
      counterText={counterText(type, users.length)}
      counterFontSize={14}
      headerIcon={{
        textureMode: 'stretch',
        texture: { src: type === 'ban' ? ICONS.ban : ICONS.verified },
      }}
      onClose={() => (type === 'admin' ? closeAdminList() : closeBanList())}
      footer={
        <UiEntity uiTransform={{ flexDirection: 'column', width: '100%' }}>
          {users.length > USERS_PER_PAGE && (
            <UiEntity
              uiTransform={{
                flexDirection: 'row',
                justifyContent: 'space-between',
                alignItems: 'center',
                margin: { top: 20 },
                padding: { left: 10, right: 10 },
              }}
            >
              <Button
                id="prev"
                value="Prev"
                variant="secondary"
                disabled={page <= 1}
                fontSize={14}
                icon={ICONS.back}
                iconTransform={{ width: 25, height: 25, margin: { left: 8 } }}
                iconBackground={{ color: pageColor(page <= 1) }}
                color={pageColor(page <= 1)}
                labelTransform={{ margin: { right: 10 } }}
                uiTransform={{ height: 42, alignItems: 'center' }}
                onMouseDown={() => setPage(page - 1)}
              />
              <Label
                value={`${page} / ${pages}`}
                fontSize={14}
                color={COLORS.textPrimary}
              />
              <Button
                id="next"
                value="<b>Next</b>"
                variant="secondary"
                disabled={page >= pages}
                fontSize={14}
                iconRight={ICONS.next}
                iconRightTransform={{ width: 25, height: 25, margin: { right: 8 } }}
                iconRightBackground={{ color: pageColor(page >= pages) }}
                color={pageColor(page >= pages)}
                labelTransform={{ margin: { left: 10 } }}
                uiTransform={{ height: 42, alignItems: 'center' }}
                onMouseDown={() => setPage(page + 1)}
              />
            </UiEntity>
          )}
          {type === 'ban' && state.moderationControl.unbanMessage && (
            <UiEntity
              uiTransform={{
                width: '100%',
                justifyContent: 'center',
                alignItems: 'center',
                margin: { top: 16 },
              }}
            >
              <Label
                value={state.moderationControl.unbanMessage}
                fontSize={14}
                color={COLORS.textPrimary}
                uiTransform={{ padding: { top: 8, bottom: 8, left: 16, right: 16 } }}
              />
            </UiEntity>
          )}
        </UiEntity>
      }
    >
      <UiEntity uiTransform={{ flexDirection: 'column', width: '100%', margin: { top: 16 } }}>
        {pageUsers.map((user, index) => (
          <UserRow
            key={addressOf(user)}
            user={user}
            index={index}
            type={type}
            onRemove={onRemove}
          />
        ))}
      </UiEntity>
    </Dialog>
  );
}

/** "Are you sure you want to remove … from the Admin list?" */
function RemoveAdminConfirmation({ admin, engine }: { admin: SceneAdmin; engine: IEngine }) {
  const [isLoading, setIsLoading] = ReactEcs.useState(false);
  const [error, setError] = ReactEcs.useState('');
  const shown =
    admin.name ||
    (admin.address ? `${admin.address.substring(0, 6)}...${admin.address.slice(-4)}` : '');

  return (
    <UiEntity
      uiTransform={{
        width: '100%',
        height: '100%',
        justifyContent: 'center',
        alignItems: 'center',
      }}
    >
      <UiEntity
        uiTransform={{
          width: 675,
          minHeight: 279,
          padding: 24,
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          borderRadius: RADIUS.lg,
        }}
        uiBackground={{ color: COLORS.surfaceElevated }}
      >
        <UiEntity uiTransform={{ flexDirection: 'row', maxWidth: 675 }}>
          <Label
            value="Are you sure you want to remove "
            fontSize={TYPE.subtitle}
            color={COLORS.textPrimary}
          />
          <Label
            value={`<b>${shown}</b>`}
            fontSize={TYPE.subtitle}
            color={COLORS.primary}
          />
          <Label
            value=" from the Admin list?"
            fontSize={TYPE.subtitle}
            color={COLORS.textPrimary}
          />
        </UiEntity>

        <Label
          value="If you proceed, they will lose access to the Admin Tools for this scene."
          fontSize={TYPE.body}
          color={COLORS.textSecondary}
          uiTransform={{ margin: { top: 12, bottom: 24 } }}
        />

        {!isLoading && (
          <UiEntity
            uiTransform={{
              flexDirection: 'row',
              justifyContent: 'center',
              alignItems: 'center',
              width: '100%',
            }}
          >
            <Button
              id="cancel-remove"
              value="<b>Cancel</b>"
              variant="secondary"
              fontSize={TYPE.button}
              color={COLORS.textPrimary}
              uiTransform={{
                width: 90,
                height: 40,
                justifyContent: 'center',
                alignItems: 'center',
                margin: { right: 30, left: 30 },
              }}
              onMouseDown={() => cancelRemoveAdmin()}
            />
            <Button
              id="confirm-remove"
              value="<b>Remove</b>"
              variant="primary"
              fontSize={TYPE.button}
              uiTransform={{
                width: 160,
                height: 40,
                justifyContent: 'center',
                alignItems: 'center',
              }}
              onMouseDown={async () => {
                if (isLoading || !admin.address) return;
                setIsLoading(true);
                const refused = await removeAdmin(admin.address);
                if (refused) setError(refused);
                else cancelRemoveAdmin();
                setIsLoading(false);
              }}
            />
          </UiEntity>
        )}
        {isLoading && <LoadingDots engine={engine} />}
        {error && <ErrorLine text={error} />}
      </UiEntity>
    </UiEntity>
  );
}
