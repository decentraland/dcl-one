import { EntityState } from '@dcl/sdk/ecs';
import type { Entity, IEngine } from '@dcl/sdk/ecs';
import type { ReactEcsRenderer } from '@dcl/sdk/react-ecs';
import type { State as CastState } from '@dcl/sdk/cast';
import type players from '@dcl/sdk/players';
import { isMobile } from '@dcl/sdk/platform';
import { renderAdminPanel } from './AdminPanel';
import { cast, closeCast, ensurePresenter } from './cast';
import { screenSrc, startClient } from './client';
import { getAdminConfig } from './config';
import { loadRealm } from './gatekeeper';
import { isAdmin, refreshAdmins } from './moderation';
import { showPresentation } from './panel';
import { CAST_SRC_PREFIX, videoScreens } from './screens';
import { clearInterval, setInterval } from './video';

// Puts the panel and the announcements on a player's screen, starts the exchange with the server,
// and follows the scene's stream and Cast while the player is an admin.

const VIRTUAL_SIZE = { virtualWidth: 1920, virtualHeight: 1080 };
// The panel is drawn once, for a 1920x1080 screen. On a phone everything is twice as large.
const MOBILE_SCALE = 2;
// Above the scene's own UI. The explorer takes 0 as "not set".
const Z_INDEX = 1000;
/** The admin list decides who sees the panel, so a read that failed is made again after this long. */
const ADMINS_RETRY_MS = 5000;

function virtualSize() {
  if (!isMobile()) return VIRTUAL_SIZE;
  return {
    virtualWidth: VIRTUAL_SIZE.virtualWidth / MOBILE_SCALE,
    virtualHeight: VIRTUAL_SIZE.virtualHeight / MOBILE_SCALE,
  };
}

/** Mounts the player's half. Returns what removes it. */
export function mountPanel(
  engine: IEngine,
  renderer: typeof ReactEcsRenderer,
  playersHelper: typeof players,
): () => void {
  // An entity of its own makes this one more renderer, beside the scene's UI and not in its place.
  const root: Entity = engine.addEntity();
  const inUse = () => engine.getEntityState(root) === EntityState.UsedEntity;
  const stopClient = startClient(engine, () => void refreshAdmins());

  let stopFollowing: (() => void) | undefined;
  let retry: ReturnType<typeof setInterval> | undefined;
  const readAdmins = async () => {
    if (!(await refreshAdmins()) || !retry) return;
    clearInterval(engine, retry);
    retry = undefined;
  };

  void loadRealm().then(() => {
    // The item may have been removed while the realm was loading.
    if (!inUse()) return;
    renderer.addUiRenderer(root, () => renderAdminPanel(engine, playersHelper.getPlayer()), {
      ...virtualSize(),
      zIndex: Z_INDEX,
    });
    stopFollowing = followCast(engine, playersHelper);
    retry = setInterval(engine, () => void readAdmins(), ADMINS_RETRY_MS);
    void readAdmins();
  });

  return () => {
    stopClient();
    stopFollowing?.();
    if (retry) clearInterval(engine, retry);
    renderer.removeUiRenderer(root);
    engine.removeEntity(root);
  };
}

/** Follows the stream and Cast while this player is an admin of a scene with screens. */
function followCast(engine: IEngine, playersHelper: typeof players): () => void {
  let unsubscribe: (() => void) | undefined;
  let presenting = false;

  const detach = () => {
    if (!unsubscribe) return;
    unsubscribe();
    unsubscribe = undefined;
    presenting = false;
    closeCast();
  };

  // A presentation that starts opens the panel on the DCL Cast section, on any tab.
  const react = (following: CastState) => {
    const was = presenting;
    presenting = following.tag === 'following' && following.show.tag !== 'none';
    if (presenting && !was) {
      const casting = videoScreens().findIndex(({ entity }) =>
        screenSrc(entity)?.startsWith(CAST_SRC_PREFIX),
      );
      showPresentation(casting < 0 ? undefined : casting);
    }
    ensurePresenter(following);
  };

  const follow = () => {
    const active =
      getAdminConfig().videoControl.isEnabled &&
      videoScreens().length > 0 &&
      isAdmin(playersHelper.getPlayer()?.userId);
    if (!active) return detach();
    if (unsubscribe) return ensurePresenter();
    const handle = cast();
    unsubscribe = handle.onChange(react);
    react(handle.state);
  };
  engine.addSystem(follow);

  return () => {
    engine.removeSystem(follow);
    detach();
  };
}
