import { Children, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { ReactElement, ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { MdBlock as NoneIcon } from 'react-icons/md';
import { VscClose as ClearIcon, VscSearch as SearchIcon } from 'react-icons/vsc';

import styles from './Flyout.module.css';

// five 112px tiles with 12px gaps, the 24px padding and the 1px border
const WIDTH = 658;
const MAX_HEIGHT = 553;
const GAP = 8;

type Props = {
  open: boolean;
  /** The control that opened it; the flyout docks beside the inspector panel it is in. */
  anchor: HTMLElement | null;
  title: string;
  /** Shown beside the title, for example the slot's colour. */
  headerExtra?: ReactNode;
  search: string;
  onSearch: (search: string) => void;
  placeholder: string;
  onClose: () => void;
  /** The search found nothing anywhere: the flyout shows that instead of its sections. */
  noMatches?: boolean;
  children: ReactNode;
};

/** Where the flyout goes: left of the inspector panel, over the viewport, level with `anchor`. */
function usePlacement(open: boolean, anchor: HTMLElement | null) {
  const [place, setPlace] = useState({ top: GAP, left: GAP, width: WIDTH, maxHeight: MAX_HEIGHT });
  useLayoutEffect(() => {
    if (!open || !anchor) return;
    const update = () => {
      const panel = (anchor.closest('.EntityInspector') ?? anchor).getBoundingClientRect();
      const row = anchor.getBoundingClientRect();
      const width = Math.max(320, Math.min(WIDTH, panel.left - GAP * 2));
      const maxHeight = Math.min(MAX_HEIGHT, window.innerHeight - GAP * 2);
      // placed for its full height, so results arriving later neither push it off screen nor move it
      const top = Math.max(GAP, Math.min(row.top - 24, window.innerHeight - maxHeight - GAP));
      setPlace({ top, left: Math.max(GAP, panel.left - GAP - width), width, maxHeight });
    };
    update();
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, [open, anchor]);
  return place;
}

/**
 * The picker that opens from a row of the AvatarShape panel (Figma `assets-flyout`): a title, a
 * search field and the choices in titled sections. A click on a choice applies it at once and the
 * flyout stays open; Escape or a click outside it closes it.
 */
export function Flyout({
  open,
  anchor,
  title,
  headerExtra,
  search,
  onSearch,
  placeholder,
  onClose,
  noMatches,
  children,
}: Props): ReactElement | null {
  const [flyout, setFlyout] = useState<HTMLDivElement | null>(null);
  const place = usePlacement(open, anchor);
  const titleId = useId();
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => event.key === 'Escape' && closeRef.current();
    const onDown = (event: MouseEvent) => {
      const target = event.target as Element;
      // The colour panel and the rows that open a flyout sit outside it but belong to it.
      if (flyout?.contains(target)) return;
      if (target.closest?.('[data-color-panel], [data-flyout-anchor]')) return;
      closeRef.current();
    };
    window.addEventListener('keydown', onKey);
    document.addEventListener('mousedown', onDown);
    return () => {
      window.removeEventListener('keydown', onKey);
      document.removeEventListener('mousedown', onDown);
    };
  }, [open, flyout]);

  if (!open) return null;
  return createPortal(
    <div
      ref={setFlyout}
      className={styles.flyout}
      role="dialog"
      aria-labelledby={titleId}
      style={{ top: place.top, left: place.left, width: place.width, maxHeight: place.maxHeight }}
    >
      <header className={styles.header}>
        <h2
          id={titleId}
          className={styles.title}
        >
          {title}
        </h2>
        {headerExtra && <div className={styles.headerExtra}>{headerExtra}</div>}
      </header>
      <div className={styles.search}>
        <SearchIcon
          className={styles.searchIcon}
          aria-hidden="true"
        />
        <input
          className={styles.searchInput}
          aria-label={placeholder}
          placeholder={placeholder}
          value={search}
          onChange={event => onSearch(event.target.value)}
          autoComplete="off"
          spellCheck={false}
          autoFocus
        />
        {search && (
          <button
            type="button"
            className={styles.clear}
            aria-label="Clear the search"
            onClick={() => onSearch('')}
          >
            <ClearIcon aria-hidden="true" />
          </button>
        )}
      </div>
      {noMatches ? (
        <div
          className={styles.noMatches}
          role="status"
        >
          <span className={styles.noMatchesIcon}>
            <SearchIcon aria-hidden="true" />
          </span>
          No matches for your search
        </div>
      ) : (
        <div
          className={styles.scroll}
          aria-live="polite"
        >
          {children}
        </div>
      )}
    </div>,
    document.body,
  );
}

type SectionProps = {
  title: string;
  loading?: boolean;
  error?: string;
  /** What to say when the section has no tiles. */
  empty?: string;
  children?: ReactNode;
};

/** One titled group of choices in a flyout, or why it has none. */
export function FlyoutSection({
  title,
  loading,
  error,
  empty = 'No results',
  children,
}: SectionProps) {
  const hasItems = Children.toArray(children).length > 0;
  return (
    <section
      className={styles.section}
      aria-label={title}
      aria-busy={loading}
    >
      <h3 className={styles.sectionTitle}>{title}</h3>
      {hasItems ? (
        <>
          <ul className={styles.tiles}>{children}</ul>
          {loading && <p className={styles.note}>Loading…</p>}
          {error && <p className={styles.error}>Could not load these: {error}</p>}
        </>
      ) : loading ? (
        <p className={styles.note}>Loading…</p>
      ) : error ? (
        <p className={styles.error}>Could not load these: {error}</p>
      ) : (
        <p className={styles.note}>{empty}</p>
      )}
    </section>
  );
}

const RARITIES = new Set([
  'common',
  'uncommon',
  'rare',
  'epic',
  'legendary',
  'mythic',
  'exotic',
  'unique',
]);

type TileProps = {
  name: string;
  thumbnail?: string;
  /** Drawn when there is no thumbnail. */
  icon?: ReactNode;
  /** A catalog item's rarity: its thumbnail sits on the rarity's light colour. */
  rarity?: string;
  /** A line under the name: what choosing it does, or where it comes from. */
  meta?: string;
  selected?: boolean;
  title?: string;
  onClick: () => void;
};

/** A choice in a flyout (Figma `editor-item-tile`). */
export function ItemTile({
  name,
  thumbnail,
  icon,
  rarity,
  meta,
  selected,
  title,
  onClick,
}: TileProps) {
  const rarityColor =
    rarity && RARITIES.has(rarity) ? `var(--palette-rarity-${rarity}-light)` : undefined;
  return (
    <li>
      <button
        type="button"
        className={styles.tile}
        aria-pressed={!!selected}
        title={title ?? name}
        onClick={onClick}
      >
        <span
          className={styles.thumb}
          style={rarityColor ? { background: rarityColor } : undefined}
        >
          {thumbnail ? (
            <img
              src={thumbnail}
              alt=""
              loading="lazy"
            />
          ) : (
            icon
          )}
        </span>
        <span className={styles.tileName}>{name}</span>
        {meta && <span className={styles.tileMeta}>{meta}</span>}
      </button>
    </li>
  );
}

/** The first choice of a flyout: empty the slot, or bring back its base item. */
export function NoneTile({
  label = 'None',
  selected,
  onClick,
}: {
  label?: string;
  selected?: boolean;
  onClick: () => void;
}) {
  return (
    <ItemTile
      name={label}
      icon={<NoneIcon className={styles.noneIcon} />}
      selected={selected}
      onClick={onClick}
    />
  );
}
