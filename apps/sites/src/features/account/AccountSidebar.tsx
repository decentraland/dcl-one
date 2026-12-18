import { useId, type ComponentType } from "react";
import { Link } from "react-router";

import {
  CopyAddress,
  ProfilePic,
  useChromeAuth,
  GeneralDelete,
  GeneralGift,
  GeneralLock,
  GeneralLogout,
  GeneralRightArrow,
  GeneralWallet,
  MenusNotifications,
  type IconProps,
} from "@dcl/one-ui";

import { shortAddress } from "@/data/lib/catalyst/format/address";

import styles from "./AccountSidebar.module.css";
import type { AccountLinkState } from "./AccountLayout";
import { ACCOUNT_COPY } from "./copy";
import { useMagicAccount } from "./useMagicAccount";

export type AccountSection = "wallets" | "notifications" | "credits" | "security" | "delete";

type Item = { id: AccountSection; href: string; Icon: ComponentType<IconProps> };

const SECTIONS: readonly Item[] = [
  { id: "wallets", href: "/account/wallets", Icon: GeneralWallet },
  { id: "notifications", href: "/account/notifications", Icon: MenusNotifications },
];

/** Listed only while its flag is on. */
const CREDITS: Item = { id: "credits", href: "/account/credits", Icon: GeneralGift };

/** The sections only an email (Magic) account has: its key and its deletion are Magic's to give. */
const SECURITY: Item = { id: "security", href: "/account/security", Icon: GeneralLock };
const DELETE: Item = { id: "delete", href: "/account/delete", Icon: GeneralDelete };

type AccountSidebarProps = {
  address: string;
  active: AccountSection | null;
  /** Whether the Credits Settings section is listed. */
  creditsSettings: boolean;
  /** Carried by each section link, so Close knows where the reader entered the settings. */
  linkState: AccountLinkState;
  className?: string;
};

/**
 * The account menu: who is signed in, the sections and log out. A rail beside the section from 1024px;
 * below it the whole `/account` screen, where each row reads as "open this section".
 */
export function AccountSidebar({ address, active, creditsSettings, linkState, className }: AccountSidebarProps) {
  const titleId = useId();
  const auth = useChromeAuth();
  const own = auth.account.toLowerCase() === address.toLowerCase();
  const name = (own && auth.name) || shortAddress(address);
  const magic = useMagicAccount(address) === true && own;

  const row = ({ id, href, Icon }: Item) => (
    <Link to={href} state={linkState} className={styles.item} aria-current={active === id ? "page" : undefined}>
      <Icon size={20} aria-hidden="true" />
      <span className={styles.itemLabel}>{ACCOUNT_COPY.sections[id]}</span>
      <GeneralRightArrow className={styles.chevron} size={20} aria-hidden="true" />
    </Link>
  );

  return (
    <nav className={[styles.root, className].filter(Boolean).join(" ")} aria-labelledby={titleId}>
      <div className={styles.top}>
        <div className={styles.user}>
          <ProfilePic
            size={72}
            name={name}
            src={own ? auth.avatarUrl : undefined}
            fallback="blockie"
            seed={address}
            status="online"
          />
          <div className={styles.userInfo}>
            <p className={styles.name} title={name}>
              {name}
            </p>
            <div className={styles.addressChip}>
              <span className={styles.address}>{shortAddress(address)}</span>
              <CopyAddress address={address} />
            </div>
          </div>
        </div>

        <div className={styles.menu}>
          <h1 id={titleId} className={styles.sectionLabel}>
            {ACCOUNT_COPY.title}
          </h1>
          <ul className={styles.items}>
            {[...SECTIONS, ...(creditsSettings ? [CREDITS] : []), ...(magic ? [SECURITY] : [])].map((item) => (
              <li key={item.id}>{row(item)}</li>
            ))}
          </ul>
        </div>
      </div>

      {/* Only for the account shown: a chrome still on another account would sign that one out. */}
      {own && auth.onSignOut ? (
        <div className={styles.bottom}>
          {magic ? row(DELETE) : null}
          <hr className={styles.divider} />
          <button type="button" className={styles.item} onClick={auth.onSignOut}>
            <GeneralLogout size={20} aria-hidden="true" />
            <span className={styles.itemLabel}>{ACCOUNT_COPY.logout}</span>
          </button>
        </div>
      ) : null}
    </nav>
  );
}
