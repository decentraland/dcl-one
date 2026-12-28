import type { IEngine } from '@dcl/sdk/ecs';
import { MessageBus } from '@dcl/sdk/message-bus';
import { send } from '~system/CommunicationsController';

// Link buttons: links an admin posts for every player in the scene, each shown as a button.
//
// They have no server copy. Each client keeps them in memory and they travel over the scene's
// message bus, so an admin who reloads, or a player who joins, asks the others for them:
// - A change or a reply is taken from an admin only, and merged link by link: the newest change of
//   a link wins, and removals travel too, so a client that knows only some links never clears the
//   others.
// - An admin's client also lists what players report (`ReportedLinks`), so an admin who reloads
//   finds what players still see. A report reaches nobody else: the admin keeps or removes each
//   link, after checking where it goes.
// - Every client shows at most `MAX_LINKS` links, the newest ones.

export type LinkButton = { id: string; name: string; url: string; hidden: boolean };
/** A version of a link that players report, and how many of them report it. */
export type ReportedLink = LinkButton & {
  players: number;
  /** How many different versions of this link players report. */
  versions: number;
};

export const MAX_LINKS = 10;
export const MAX_LINK_NAME_LENGTH = 24;
export const MAX_LINK_URL_LENGTH = 512;
const MAX_LINK_ID_LENGTH = 64;
// Players whose reports an admin's client keeps at most: a new one replaces the oldest.
export const MAX_REPORTERS = 100;
// Reported versions that the admin's panel lists at most, the ones most players hold first.
const MAX_REPORTED = 2 * MAX_LINKS;
// A report cannot date a link further ahead than this: the next change has to be newer.
const MAX_CLOCK_SKEW_MS = 24 * 60 * 60 * 1000;
// Removed links that a client remembers, to pass the removal on to one that missed it.
const MAX_REMOVED_LINKS = 50;
const REQUEST_INTERVAL_SECONDS = 1;
// How often an admin answers requests: the ones that arrive in between get one answer.
const ADMIN_ANSWER_INTERVAL_SECONDS = 1;
const MAX_REQUESTS = 10;
// The longest wait for the admin list before the first request: a reply is read against it.
const MAX_ADMIN_LIST_WAIT_SECONDS = 10;
// How often a player answers the same admin's requests.
const PLAYER_ANSWER_INTERVAL_MS = 5000;

const MSG = {
  SET: 'admin:link-set',
  REMOVE: 'admin:link-remove',
  REQUEST: 'admin:links-request',
  SYNC: 'admin:links-sync',
} as const;

// The host is a domain name in plain ASCII (letters, digits and hyphens, dot-separated), with a
// top-level domain and an optional port, so what the panel shows is what opens:
// - A letter from another alphabet that looks like a Latin one, or an invisible character, would
//   show one site and open another (its punycode `xn--…` form). A punycode name itself is allowed,
//   since it shows as it opens.
// - An `@` or `\` would open a different host than the one before it.
// - An address such as `127.0.0.1`, or `0x7f.1`, has no top-level domain.
// The rest of the URL has no `<` or `>`: the panel draws it as a label, where a tag such as
// `<size=200>` would cover the host. A URL carries them percent-encoded, as `%3C` and `%3E`.
const HOST_LABEL = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const LINK_URL = new RegExp(
  `^https?://(?:${HOST_LABEL}\\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})(?::\\d{1,5})?(?:[/?#][^\\s<>]*)?$`,
  'i',
);
// The explorer reads tags like `<color=red>` or `<size=80>` in a label's text.
const TEXT_TAG = /<[^>]*>|[<>]/g;

/** A link with the time of its last change: the newest change of a link wins on every client. */
type VersionedLink = LinkButton & { at: number };
type RemovedLink = { id: string; at: number };
// Two changes of a link can carry the same time, from two admins in the same millisecond. Every
// client then keeps the same one: a removal, or else the change whose text sorts last.
const REMOVAL_TIE = '\uffff';
function tieOf(link: LinkButton): string {
  return JSON.stringify([link.name, link.url, link.hidden]);
}
// `held`: this client had the link. A removal of a link it never had is forgotten first, so made-up
// links that an admin removes do not push out the removals of real ones.
type Removal = { at: number; held: boolean };
type Version = { at: number; tie: string };

export function isValidLinkUrl(value: string): boolean {
  const url = value.trim();
  return url.length <= MAX_LINK_URL_LENGTH && LINK_URL.test(url);
}

/** The name as players see it: no formatting tags, trimmed and cut to its limit. */
export function linkName(value: string): string {
  return nameText(value).slice(0, MAX_LINK_NAME_LENGTH).trim();
}

/** The name without its formatting tags, uncut: what the name counter counts. */
export function nameText(value: string): string {
  return value.replace(TEXT_TAG, '').trim();
}

/** The link as it can be posted, or `null` for one with no name or no usable URL. */
export function parseLinkButton(value: Partial<LinkButton> | null | undefined): LinkButton | null {
  if (typeof value?.id !== 'string' || typeof value.name !== 'string') return null;
  if (typeof value.url !== 'string' || !isValidLinkUrl(value.url)) return null;
  const name = linkName(value.name);
  if (!name || !value.id || value.id.length > MAX_LINK_ID_LENGTH) return null;
  return { id: value.id, name, url: value.url.trim(), hidden: !!value.hidden };
}

/** The host that the link opens, in full: what an admin checks before keeping a reported link. */
export function linkHost(url: string): string {
  return url
    .trim()
    .replace(/^https?:\/\//i, '')
    .split(/[/?#]/)[0];
}

/**
 * A host cut into lines of at most `length` characters, at its dots where it can, so all of it
 * shows. A part longer than a line is cut where the line ends.
 */
export function hostLines(host: string, length: number): string[] {
  const lines: string[] = [];
  let line = '';
  for (const part of host.split(/(?<=\.)/)) {
    if (line && line.length + part.length > length) {
      lines.push(line);
      line = '';
    }
    line += part;
    while (line.length > length) {
      lines.push(line.slice(0, length));
      line = line.slice(length);
    }
  }
  if (line) lines.push(line);
  return lines;
}

/** Ids start with the time a link was added, so every client shows the links in that order. */
export function byId(a: LinkButton, b: LinkButton): number {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export function newLinkId(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * The links that players say they hold. A player can make a link up, or report a real link with
 * another URL, so these are only listed in an admin's panel, every version apart: they reach
 * nobody else until an admin keeps one.
 */
export class ReportedLinks {
  // In the order the reports came, the oldest first.
  private readonly bySender = new Map<string, Map<string, VersionedLink>>();

  /**
   * Records a player's report, in place of their last one. When `MAX_REPORTERS` players have
   * reported, the oldest report makes room, so wallets that report once cannot keep out the
   * players who report later.
   */
  record(sender: string, values: unknown): void {
    if (!Array.isArray(values)) return;
    const key = sender.toLowerCase();
    this.bySender.delete(key);
    while (this.bySender.size >= MAX_REPORTERS) {
      this.bySender.delete(this.bySender.keys().next().value!);
    }
    const links = new Map<string, VersionedLink>();
    for (const value of values.slice(0, MAX_LINKS)) {
      const link = parseLinkButton(value);
      if (!link) continue;
      const at = Number.isFinite(value.at) ? value.at : 0;
      links.set(link.id, { ...link, at: Math.min(at, Date.now() + MAX_CLOCK_SKEW_MS) });
    }
    this.bySender.set(key, links);
  }

  /** Drops what a player reported, once they leave the scene. */
  forget(sender: string): void {
    this.bySender.delete(sender.toLowerCase());
  }

  /** Drops a removed link from every report, so it is not listed again once its removal is forgotten. */
  drop(id: string): void {
    for (const links of this.bySender.values()) links.delete(id);
  }

  /** The newest change of the link that a player reported, 0 for none. */
  version(id: string): number {
    let newest = 0;
    for (const links of this.bySender.values()) newest = Math.max(newest, links.get(id)?.at ?? 0);
    return newest;
  }

  /**
   * At most `limit` versions of links that are not `known`: the ones most players hold, and among
   * those the ones reported last, so the answers to an admin's request after a reload are listed
   * before older reports. They are listed in the order the links were added.
   */
  list(known: (id: string) => boolean, limit: number): ReportedLink[] {
    const versions = new Map<string, ReportedLink>();
    for (const links of [...this.bySender.values()].reverse()) {
      for (const { at: _at, ...link } of links.values()) {
        if (known(link.id)) continue;
        const key = JSON.stringify([link.id, link.name, link.url, link.hidden]);
        const version = versions.get(key);
        if (version) version.players += 1;
        else versions.set(key, { ...link, players: 1, versions: 1 });
      }
    }
    const listed = [...versions.values()]
      .sort((a, b) => b.players - a.players)
      .slice(0, limit)
      .sort((a, b) => byId(a, b) || b.players - a.players);
    const counts = new Map<string, number>();
    for (const link of listed) counts.set(link.id, (counts.get(link.id) ?? 0) + 1);
    for (const link of listed) link.versions = counts.get(link.id)!;
    return listed;
  }
}

export type LinkSync = {
  /** The posted links, the oldest first. */
  links(): LinkButton[];
  /** The posted links that are not hidden: the buttons players see. */
  visible(): LinkButton[];
  /** Versions of links that players hold and this admin's client does not know. */
  reported(): ReportedLink[];
  /**
   * Posts a link, or a change to one; keeping a reported link posts it the same way. `false`:
   * nothing was posted, because the link has no name or usable URL, or the scene already has the
   * most links it can show.
   */
  post(link: LinkButton): boolean;
  remove(id: string): void;
  stop(): void;
};

type Players = {
  /** This client's player, or with a user id the player with that wallet if this client sees them. */
  getPlayer(user?: { userId: string }): { userId: string } | null | undefined;
  onEnterScene(cb: (player: { userId: string }) => void): void;
  onLeaveScene(cb: (userId: string) => void): void;
};

type Handler = (payload: any, sender: string) => void;

/**
 * Keeps this client's copy of the link buttons. `isAdmin` tells whether a wallet may post them,
 * and `adminsLoaded` whether that list is known yet: the client asks for the links once it is.
 */
export function startLinkSync(
  engine: IEngine,
  players: Players,
  isAdmin: (wallet: string) => boolean,
  adminsLoaded: () => boolean,
): LinkSync {
  const links = new Map<string, VersionedLink>();
  const removed = new Map<string, Removal>();
  const reportedLinks = new ReportedLinks();
  let sorted: LinkButton[] = [];
  let visible: LinkButton[] = [];
  let reported: ReportedLink[] = [];
  let stopped = false;
  // A reply from another admin: the request below stops.
  let answered = false;
  const answeredAdmins = new Map<string, number>();

  const handlers = new Map<string, Handler>();
  const bus = new MessageBus();
  function on(type: string, handler: Handler) {
    const guarded: Handler = (payload, sender) => {
      if (!stopped) handler(payload, sender);
    };
    handlers.set(type, guarded);
    bus.on(type, guarded);
  }

  // `MessageBus.emit` queues and can drop a message sent right after another: send directly.
  function emit(type: string, payload: unknown, local = false) {
    if (local) handlers.get(type)?.(payload, 'self');
    send({ message: JSON.stringify({ message: type, payload }) }).catch(() => {});
  }

  const fromAdmin = (sender: string) => sender === 'self' || isAdmin(sender);
  const localWallet = () => players.getPlayer()?.userId;
  const isLocalAdmin = () => {
    const wallet = localWallet();
    return !!wallet && isAdmin(wallet);
  };
  // A report counts only from a player whose avatar this client sees: a wallet that only sends
  // messages cannot report. The players helper names the ones who arrive after this starts, in any
  // letter case; it finds the ones already here by their exact address.
  const present = new Set<string>();
  const hasAvatar = (wallet: string) =>
    present.has(wallet.toLowerCase()) ||
    !!(
      players.getPlayer({ userId: wallet }) ?? players.getPlayer({ userId: wallet.toLowerCase() })
    );

  // What the panel and the buttons read every frame, worked out once a change arrives.
  function update() {
    sorted = Array.from(links.values(), ({ at: _at, ...link }) => link).sort(byId);
    visible = sorted.filter(link => !link.hidden);
    reported = reportedLinks.list(id => links.has(id) || removed.has(id), MAX_REPORTED);
  }

  function version(id: string): Version {
    const link = links.get(id);
    if (link) return { at: link.at, tie: tieOf(link) };
    const removal = removed.get(id);
    return removal ? { at: removal.at, tie: REMOVAL_TIE } : { at: 0, tie: '' };
  }

  function isNewer(at: number, tie: string, id: string): boolean {
    const known = version(id);
    return at > known.at || (at === known.at && tie > known.tie);
  }

  /** The time of a change this client makes: newer than any it knows, even with a slow clock. */
  function nextVersion(id: string): number {
    return Math.max(Date.now(), version(id).at + 1, reportedLinks.version(id) + 1);
  }

  function setLink(value: Partial<VersionedLink>) {
    const link = parseLinkButton(value);
    const at = value?.at;
    if (!link || typeof at !== 'number' || !isNewer(at, tieOf(link), link.id)) return;
    removed.delete(link.id);
    links.set(link.id, { ...link, at });
    // Two admins can add links at once, or one who reloaded can add a link while players still
    // see others. Every client then drops the oldest ones, the same ones everywhere, since an id
    // starts with the time its link was added.
    while (links.size > MAX_LINKS) {
      links.delete([...links.keys()].reduce((a, b) => (a < b ? a : b)));
    }
  }

  function removeLink(value: Partial<RemovedLink>) {
    const { id, at } = value ?? {};
    if (typeof id !== 'string' || typeof at !== 'number' || !isNewer(at, REMOVAL_TIE, id)) return;
    const held = links.delete(id) || !!removed.get(id)?.held;
    reportedLinks.drop(id);
    removed.delete(id);
    removed.set(id, { at, held });
    if (removed.size > MAX_REMOVED_LINKS) {
      const forget = [...removed].find(([, removal]) => !removal.held) ?? [...removed][0];
      removed.delete(forget[0]);
    }
  }

  on(MSG.SET, (payload, sender) => {
    if (!fromAdmin(sender)) return;
    setLink(payload);
    update();
  });

  on(MSG.REMOVE, (payload, sender) => {
    if (!fromAdmin(sender)) return;
    removeLink(payload);
    update();
  });

  on(MSG.SYNC, (payload, sender) => {
    if (!fromAdmin(sender)) {
      if (!isLocalAdmin() || !hasAvatar(sender)) return;
      reportedLinks.record(sender, payload?.links);
      update();
      return;
    }
    answered = true;
    for (const link of Array.isArray(payload?.links) ? payload.links : []) setLink(link);
    for (const gone of Array.isArray(payload?.removed) ? payload.removed : []) removeLink(gone);
    update();
  });

  function sendState() {
    emit(MSG.SYNC, {
      links: Array.from(links.values()),
      removed: Array.from(removed, ([id, { at }]) => ({ id, at })),
    });
  }

  // An admin, or a client that does not know its player yet, answers anyone, but at most once a
  // second: the requests that arrive in between get one answer, sent by the system below. A
  // player's links are only read by an admin's client, so a player answers only an admin, and the
  // same admin once in a while, since every player in the scene answers each request.
  let clock = 0;
  let lastAnswer = -Infinity;
  let answerQueued = false;
  function answer(requester: string) {
    if ((!links.size && !removed.size) || requester === 'self') return;
    const wallet = localWallet();
    if (wallet && !isAdmin(wallet)) {
      if (!isAdmin(requester)) return;
      const key = requester.toLowerCase();
      const now = Date.now();
      if (now - (answeredAdmins.get(key) ?? -Infinity) < PLAYER_ANSWER_INTERVAL_MS) return;
      answeredAdmins.set(key, now);
      sendState();
      return;
    }
    if (clock - lastAnswer >= ADMIN_ANSWER_INTERVAL_SECONDS) {
      lastAnswer = clock;
      sendState();
    } else {
      answerQueued = true;
    }
  }

  on(MSG.REQUEST, (_payload, sender) => answer(sender));

  players.onEnterScene(player => {
    if (stopped || !player?.userId) return;
    present.add(player.userId.toLowerCase());
    answer(player.userId);
  });

  players.onLeaveScene(userId => {
    if (stopped || !userId) return;
    present.delete(userId.toLowerCase());
    reportedLinks.forget(userId);
    answeredAdmins.delete(userId.toLowerCase());
    update();
  });

  // Asks for the links until an admin answers, a few times: a message can be lost. A reply is read
  // against the admin list, so the first request waits for it.
  let waited = 0;
  let requests = 0;
  function request(dt: number) {
    if (answered || requests >= MAX_REQUESTS) return;
    waited += dt;
    if (!requests && !adminsLoaded() && waited < MAX_ADMIN_LIST_WAIT_SECONDS) return;
    if (requests && waited < REQUEST_INTERVAL_SECONDS) return;
    waited = 0;
    requests += 1;
    emit(MSG.REQUEST, {});
  }
  function tick(dt: number) {
    clock += dt;
    if (answerQueued && clock - lastAnswer >= ADMIN_ANSWER_INTERVAL_SECONDS) {
      answerQueued = false;
      lastAnswer = clock;
      sendState();
    }
    request(dt);
  }
  engine.addSystem(tick);
  if (adminsLoaded()) {
    requests = 1;
    emit(MSG.REQUEST, {});
  }

  return {
    links: () => sorted,
    visible: () => visible,
    reported: () => reported,
    post(button) {
      const link = parseLinkButton(button);
      if (!link) return false;
      if (!links.has(link.id) && links.size >= MAX_LINKS) return false;
      emit(MSG.SET, { ...link, at: nextVersion(link.id) }, true);
      return true;
    },
    remove(id) {
      emit(MSG.REMOVE, { id, at: nextVersion(id) }, true);
    },
    stop() {
      stopped = true;
      engine.removeSystem(tick);
    },
  };
}

let active: LinkSync | null = null;

/** The link buttons of the scene's Admin Tools, `null` while they are turned off. */
export function getLinkSync(): LinkSync | null {
  return active;
}

export function setLinkSync(sync: LinkSync | null): void {
  active?.stop();
  active = sync;
}
