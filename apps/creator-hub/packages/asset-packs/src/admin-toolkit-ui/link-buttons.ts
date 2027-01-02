import type { LinkButton } from '../definitions';

export const MAX_LINKS = 10;
export const MAX_LINK_NAME_LENGTH = 24;
export const MAX_LINK_URL_LENGTH = 512;
const MAX_LINK_ID_LENGTH = 64;
// Players whose reports an admin's client keeps at most.
const MAX_REPORTERS = 100;
// A report cannot date a link further ahead than this: the next change has to be newer.
const MAX_CLOCK_SKEW_MS = 24 * 60 * 60 * 1000;

// The host has a dot, and no `@`: `https://slido.com@other.com` opens other.com.
const LINK_URL = /^https?:\/\/[^\s/?#@]+\.[^\s/?#@]+(?:[/?#]\S*)?$/i;

/** A link with the time of its last change: the newest change of a link wins on every client. */
export type VersionedLink = LinkButton & { at: number };

export function isValidLinkUrl(value: string): boolean {
  const url = value.trim();
  return url.length <= MAX_LINK_URL_LENGTH && LINK_URL.test(url);
}

/** The link as it can be posted, or `null` for one with no name or no usable URL. */
export function parseLinkButton(value: Partial<LinkButton> | null | undefined): LinkButton | null {
  if (typeof value?.id !== 'string' || typeof value.name !== 'string') return null;
  if (typeof value.url !== 'string' || !isValidLinkUrl(value.url)) return null;
  const name = value.name.trim().slice(0, MAX_LINK_NAME_LENGTH).trim();
  if (!name || !value.id || value.id.length > MAX_LINK_ID_LENGTH) return null;
  return { id: value.id, name, url: value.url.trim(), hidden: !!value.hidden };
}

/**
 * The links that players say they hold. An admin who reloads starts with none, and the players in
 * the scene can be the only ones who still have them. A player can make a link up, so these are
 * only listed in an admin's panel: they reach nobody else until an admin keeps them. Where reports
 * of a link differ, the version that most players hold is listed.
 */
export class ReportedLinks {
  private readonly bySender = new Map<string, Map<string, VersionedLink>>();

  record(sender: string, values: unknown): void {
    if (!Array.isArray(values)) return;
    const key = sender.toLowerCase();
    if (!this.bySender.has(key) && this.bySender.size >= MAX_REPORTERS) return;
    const links = new Map<string, VersionedLink>();
    for (const value of values.slice(0, MAX_LINKS)) {
      const link = parseLinkButton(value);
      if (!link) continue;
      const at = Number.isFinite(value.at) ? value.at : 0;
      links.set(link.id, { ...link, at: Math.min(at, Date.now() + MAX_CLOCK_SKEW_MS) });
    }
    this.bySender.set(key, links);
  }

  /** The newest change of the link that a player reported, 0 for none. */
  version(id: string): number {
    let newest = 0;
    for (const links of this.bySender.values()) newest = Math.max(newest, links.get(id)?.at ?? 0);
    return newest;
  }

  /** At most `limit` links that are not `known`, the ones most players hold first. */
  list(known: (id: string) => boolean, limit: number): LinkButton[] {
    const votes = new Map<string, { link: LinkButton; count: number }>();
    for (const links of this.bySender.values()) {
      for (const { at: _at, ...link } of links.values()) {
        if (known(link.id)) continue;
        const key = JSON.stringify([link.id, link.name, link.url, link.hidden]);
        const vote = votes.get(key);
        if (vote) vote.count += 1;
        else votes.set(key, { link, count: 1 });
      }
    }
    const listed = new Map<string, LinkButton>();
    for (const { link } of [...votes.values()].sort((a, b) => b.count - a.count)) {
      if (listed.size >= limit) break;
      if (!listed.has(link.id)) listed.set(link.id, link);
    }
    return [...listed.values()].sort(byId);
  }
}

/** Ids start with the time a link was added, so every client shows the links in that order. */
export function byId(a: LinkButton, b: LinkButton): number {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export function newLinkId(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}
