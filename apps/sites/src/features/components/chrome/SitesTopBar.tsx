import {
  type CSSProperties,
  type ReactNode,
  lazy,
  Suspense,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useLocation } from "react-router";
import {
  SitesNotificationsDialog,
  notificationMedia,
  dclLogoUrl as logo,
  useScrolledMark,
  SitesLocaleContext,
  type ChromeTopBarProps,
  useChromeAuth,
  ChromeLink,
  useSiteLayout,
  decentralandPublicNavSections,
  NavBar,
  NavManaBalance,
  GeneralMarketplace,
  GeneralPlayers,
  MenusLeave,
  GeneralWallet,
  GeneralSecondaryBarSettingsOutline,
  GeneralSecondaryBarWearables,
  type NavBarLinkProps,
  WebSelect,
} from "@dcl/one-ui";
import { chainLabel } from "@shop/model/chain";
import { BELOW_HUNDREDTH, isBelowHundredth, manaToHundredths } from "@/data/lib/account/wallet";
import { browserProvider, web3Usable } from "@/data/lib/auth/shop-wallet";
import { selectEthereumChain, selectSettlementChain } from "@shop/checkout/chain/selection";
import { shopChainEnvironment } from "@web-core/shop-chain-env";
import { formatMana } from "@shop/checkout/lib/mana-format";
import { useManaBalanceRead } from "@/data/lib/shop/mana-balance";
import { shopChainReader, type ChainReader } from "@/data/lib/shop/checkout/chain/rpc";
import { useWalletAccount, useWalletChain } from "@dcl/one-ui/apps/shop/wallet-account";
import type { Eip1193Provider } from "@web-core/auth/eip1193";
import {
  type Notification,
  notificationBody,
  notificationImage,
  notificationLink,
  notificationTitle,
  relativeTime,
  unreadCount,
} from "@web-core/notifications/notificationsView";
import { useMarketplaceHere } from "@/data/lib/shop/marketplace-access";
import { sitesNavigationLabel } from "./sites-navigation-copy";
import { navProfileCopy } from "./nav-profile-copy";
import { NOTIFICATION_PAGE_LIMIT } from "@/data/lib/chrome";
import { useChromeNotifications } from "./useChromeNotifications";
import styles from "./SitesTopBar.module.css";
import { reportAccountMenuOpened, reportBalanceClicked, reportNetworkSwitchRequested, reportTopBarSignIn } from "../../shop/market/lib/funnelEvents";
import * as accountEvents from "../../account/accountEvents";

function inboxDescription(row: Notification) {
  const body = notificationBody(row);
  if (body || !["item_sold", "bid_received", "bid_accepted"].includes(row.type)) return body;
  const { nftName, price } = row.metadata;
  const name = typeof nftName === "string" ? nftName : "";
  if (row.type === "item_sold" || typeof price !== "string" || !/^\d{1,78}$/.test(price)) return name;
  return [name, `${formatMana(BigInt(price))} MANA`].filter(Boolean).join(" · ");
}

// The open menu's portrait draws in the Bevy avatar preview iframe through the Shop's stage, loaded only once a menu
// opens.
const BevyStage = lazy(() => import("../../shop/detail/components/AvatarStage").then((m) => ({ default: m.BevyStage })));

/**
 * The portrait's view: the size and place the body snapshot shows the avatar at, still, turned by dragging (no pan),
 * with no floor shadow, which the frame's edge would cut.
 * Calibrated for Bevy, the portrait's only renderer.
 */
const PORTRAIT_VIEW = {
  urns: [],
  disableBackground: true,
  disableLoader: true,
  hideControls: true,
  disableAutoRotate: true,
  panning: false,
  shadow: "off" as const,
  zoom: 15,
  offsetY: -0.09,
};

/**
 * The signed-in account in the open menu, mounted only while the menu is open: Bevy, or the snapshot until it has drawn
 * and wherever it cannot. No Unity fallback, so no flag or device probe is read.
 */
function AccountPortrait({ address, snapshot }: { address: string; snapshot: ReactNode }) {
  return (
    <Suspense fallback={snapshot}>
      <BevyStage
        options={{ ...PORTRAIT_VIEW, profile: address }}
        unityMode="marketplace"
        cover={snapshot}
        unavailable={snapshot}
        hiddenUntilDrawn
        decorative
      />
    </Suspense>
  );
}

/** decentraland.org's marks in the NavBar's slots. */
const SITE_ICONS = {
  logo: <img src={logo} width={40} height={40} alt="" />,
  menu: (
    <svg
      className={styles.menuIcon}
      width="24"
      height="24"
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
    >
      <path
        d="M3 6H21"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
      />
      <path
        d="M3 12H21"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
      />
      <path
        d="M3 18H21"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
      />
    </svg>
  ),
  notifications: (
    <svg
      width="24"
      height="24"
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
    >
      <path
        d="M12 21.75C13.1 21.75 14 20.85 14 19.75H10C10 20.85 10.89 21.75 12 21.75ZM18 15.75V10.75C18 7.68 16.36 5.11 13.5 4.43V3.75C13.5 2.92 12.83 2.25 12 2.25C11.17 2.25 10.5 2.92 10.5 3.75V4.43C7.63 5.11 6 7.67 6 10.75V15.75L4 17.75V18.75H20V17.75L18 15.75Z"
        fill="currentColor"
      />
    </svg>
  ),
};

function ProfileNetwork({ provider, label, ethereum, polygon }: { provider: Eip1193Provider; label: string; ethereum: number; polygon: number }) {
  const { chainId, pendingChainId, switchTo } = useWalletChain(provider);
  if (chainId === null) return null;
  return (
    <WebSelect
      aria-label={label}
      value={pendingChainId ?? chainId}
      disabled={pendingChainId !== null}
      onChange={(event) => {
        const target = Number(event.currentTarget.value);
        void reportNetworkSwitchRequested(chainId, target);
        void switchTo(target);
      }}
    >
      {chainId !== ethereum && chainId !== polygon ? (
        <option value={chainId} disabled>{chainLabel(chainId)}</option>
      ) : null}
      <option value={ethereum}>{chainLabel(ethereum)}</option>
      <option value={polygon}>{chainLabel(polygon)}</option>
    </WebSelect>
  );
}

// The header reads it on every page, so a read stays fresh for five minutes, a focus included. A Shop purchase, a creator
// publish and an accepted bid invalidate the key at once; MANA that moves anywhere else (a NAME claim, a rental, a transfer
// from outside the app) shows on the first focus after those five minutes.
const HEADER_MANA_STALE_MS = 5 * 60_000;

/** The Sites host adapts real chrome state; the shared component owns navigation UI. */
export default function SitesTopBar({
  active,
  signedIn,
  account,
  transparent,
  shadeOnScroll = false,
  onSignIn,
  onSignOut,
  signInHref = "/shop/my-items",
  fetchNotifications,
  mobileNavigation,
  accountControl,
  balances,
  onNavigate,
  manaReader = shopChainReader(),
}: ChromeTopBarProps & { shadeOnScroll?: boolean; manaReader?: Pick<ChainReader, "call" | "callAt" | "blockNumber"> }) {
  const NavigationLink = useMemo(
    () =>
      function NavigationLink(props: NavBarLinkProps) {
        return <ChromeLink {...props} onNavigate={onNavigate} />;
      },
    [onNavigate],
  );
  const auth = useChromeAuth();
  const layout = useSiteLayout();
  const { pathname, search } = useLocation();
  const headerRef = useRef<HTMLElement>(null);
  useScrolledMark(headerRef, shadeOnScroll);
  const locale = useContext(SitesLocaleContext)?.locale ?? "en";
  const { labels: localizedLabels, actions: actionLabels, walletNetwork, manaTips } = navProfileCopy[locale];
  const labels = active === "shop" ? { ...localizedLabels, signIn: navProfileCopy.en.labels.signIn } : localizedLabels;
  const [profileOpen, setProfileOpen] = useState(false);
  const isIn = signedIn ?? auth.signedIn;
  const address = account ?? auth.account;
  const signIn = onSignIn ?? auth.onSignIn;
  const signOut = onSignOut ?? auth.onSignOut;
  const switchAccount = auth.onSwitchAccount;
  const [notificationOwner, setNotificationOwner] = useState<{
    account: string;
    pathname: string;
  } | null>(null);
  const identity = isIn && address ? address.toLowerCase() : null;
  const marketplaceAvailable = useMarketplaceHere(identity);
  const profileWalletAvailable = identity !== null && web3Usable({ signer: identity });
  const provider = profileWalletAvailable ? browserProvider() : null;
  const walletAccount = useWalletAccount(provider);
  const matchingWallet = provider !== null && identity !== null && walletAccount === identity;
  // LAND, the nav's Marketplace link, is for anyone signed in (market/access-rule.ts `everyone`), whatever wallet.
  const marketplaceEligible = marketplaceAvailable;
  const notificationsOpen =
    identity !== null &&
    notificationOwner?.account === identity &&
    notificationOwner.pathname === pathname;
  const profileMatches = identity !== null && auth.account.toLowerCase() === identity;
  const ready = auth.notificationsReady !== false && profileMatches;
  const load = fetchNotifications ?? auth.fetchNotifications;
  useEffect(() => {
    setNotificationOwner(null);
  }, [identity, pathname]);

  const { inbox: notifications, read } = useChromeNotifications(
    identity,
    ready ? load : undefined,
    ready ? auth.markNotificationsRead : undefined,
  );
  const rows = notifications.data;
  const headerManaAccount = matchingWallet ? identity : null;
  const chainEnvironment = shopChainEnvironment();
  const ethereum = selectEthereumChain(chainEnvironment);
  const polygon = selectSettlementChain(chainEnvironment);
  const { data: mana } = useManaBalanceRead(headerManaAccount, ethereum, manaReader, HEADER_MANA_STALE_MS);
  const { data: polygonMana } = useManaBalanceRead(headerManaAccount, polygon, manaReader, HEADER_MANA_STALE_MS);
  const manaFormat = useMemo(() => {
    try {
      return new Intl.NumberFormat(locale, { maximumFractionDigits: 2 });
    } catch {
      return new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });
    }
  }, [locale]);
  const headerMana = headerManaAccount
    ? ([
        ["ethereum", mana, manaTips.ethereum],
        ["polygon", polygonMana, manaTips.polygon],
      ] as const).map(([network, wei, tip]) => {
        if (wei === undefined) return null;
        // The same cut as /account/wallets shows: to the hundredth, never rounded up, "< 0.01" under one.
        const shown = isBelowHundredth(wei) ? BELOW_HUNDREDTH : manaFormat.format(manaToHundredths(wei));
        return (
          <NavManaBalance
            key={network}
            as={NavigationLink}
            href="/account/wallets"
            network={network}
            label={shown}
            tooltip={tip}
            aria-label={`${shown} ${tip}`}
            onClick={() => {
              void reportBalanceClicked(network);
              void accountEvents.reportMenuBalanceClicked(network);
            }}
            data-testid={`navbar-mana-${network}`}
          />
        );
      })
    : null;
  const actions = useMemo(
    () => [
      {
        label: actionLabels.viewProfile,
        icon: <GeneralPlayers size={20} aria-hidden="true" />,
        href: `/profile/${encodeURIComponent(address.toLowerCase())}`,
        onFollow: () => void accountEvents.reportMenuOptionClicked("profile", "/profile"),
      },
      {
        label: actionLabels.myAssets,
        href: "/shop/my-items",
        onFollow: () => void accountEvents.reportMenuOptionClicked("my_assets", "/shop/my-items"),
        icon: <GeneralSecondaryBarWearables size={20} aria-hidden="true" />,
      },
      {
        label: actionLabels.accountSettings,
        href: "/account",
        onFollow: () => void accountEvents.reportMenuOptionClicked("account", "/account"),
        icon: <GeneralSecondaryBarSettingsOutline size={20} aria-hidden="true" />,
      },
      {
        label: actionLabels.shopAuthorizations,
        href: "/shop/settings",
        onFollow: () => void accountEvents.reportMenuOptionClicked("marketplace_authorizations", "/shop/settings"),
        icon: <GeneralMarketplace size={20} aria-hidden="true" />,
      },
      ...(signOut
        ? [
            {
              label: actionLabels.logout,
              onSelect: () => accountEvents.reportMenuSignOutThen(signOut),
              icon: <MenusLeave size={20} aria-hidden="true" />,
              separated: true,
            },
          ]
        : switchAccount
          ? [
              {
              label: actionLabels.switchAccount,
                onSelect: switchAccount,
                icon: <GeneralWallet size={20} aria-hidden="true" />,
                separated: true,
              },
            ]
          : []),
    ],
    [address, actionLabels, switchAccount, signOut],
  );
  const panel = notificationsOpen ? (
    <SitesNotificationsDialog
      presentation="popover"
      onClose={() => setNotificationOwner(null)}
      onRetry={() => void notifications.refetch()}
      pageLimit={NOTIFICATION_PAGE_LIMIT}
      onMarkRead={ready && auth.markNotificationsRead ? read.mutate : undefined}
      markingRead={read.isPending}
      readFailed={read.isError && rows?.some((row) => !row.read && read.variables.includes(row.id))}
      state={
        notifications.isError || notifications.isPaused || (ready && !load)
          ? "error"
          : notifications.isPending
            ? "loading"
            : "ready"
      }
      rows={(rows ?? []).map((row) => {
        const image = notificationImage(row);
        return {
          id: row.id,
          type: row.type,
          title: notificationTitle(row),
          description: inboxDescription(row),
          ...notificationMedia(row.type, image),
          eventImage: image && /^https:\/\//i.test(image) ? image : undefined,
          href: notificationLink(row) ?? undefined,
          time: relativeTime(row.timestamp, Date.now()),
          unread: !row.read,
        };
      })}
      Link={NavigationLink}
    />
  ) : null;
  const sections = mobileNavigation ?? layout?.sections;
  const { desktop, mobile } = decentralandPublicNavSections(active, pathname, {
    search,
    marketplaceEligible,
    translateLabel: (label) => sitesNavigationLabel(locale, label),
  });
  const avatarColor = profileMatches ? auth.avatarColor : undefined;
  return (
    <header
      aria-label="Decentraland"
      className={styles.root}
      ref={headerRef}
      data-shade-on-scroll={shadeOnScroll || undefined}
      data-transparent={(transparent && !shadeOnScroll) || undefined}
      style={
        avatarColor
          ? ({
              "--dcl-navbar-avatar-background": avatarColor,
            } as CSSProperties)
          : undefined
      }
    >
      <NavBar
        sections={desktop}
        mobileSections={mobile}
        icons={SITE_ICONS}
        linkComponent={NavigationLink}
        {...(identity
          ? {
              account: {
                address,
                ...(profileMatches && auth.bodyUrl ? { bodyUrl: auth.bodyUrl } : {}),
                renderPortrait: (snapshot: ReactNode) => (
                  <AccountPortrait key={identity} address={identity} snapshot={snapshot} />
                ),
                ...(profileMatches && auth.name ? { name: auth.name } : {}),
                ...(profileMatches && auth.avatarUrl
                  ? { avatarUrl: auth.avatarUrl }
                  : {}),
              },
            }
          : { signIn: signIn ? { onSelect: () => (void reportTopBarSignIn(), void accountEvents.reportMenuSignIn(), signIn()) } : { href: signInHref } })}
        balanceAction={
          isIn ? (
            <div className={styles.balances}>
              {balances}
              {headerMana?.some(Boolean) ? <div className={styles.mana}>{headerMana}</div> : null}
            </div>
          ) : undefined
        }
        accountControl={accountControl}
        accountActions={actions}
        accountMenuAppearance="profile"
        accountMenuNetwork={profileOpen && matchingWallet && provider ? (
          <ProfileNetwork provider={provider} label={walletNetwork} ethereum={ethereum} polygon={polygon} />
        ) : undefined}
        onAccountMenuOpenChange={(open) => {
          setProfileOpen(open);
          if (open) {
            void reportAccountMenuOpened();
            void accountEvents.reportMenuOpened();
          }
        }}
        labels={rows?.length === NOTIFICATION_PAGE_LIMIT
          ? { ...labels, unreadNotifications: (count) => `Notifications, ${count} unread in the latest ${NOTIFICATION_PAGE_LIMIT}` }
          : labels}
        locale={locale}
        mobileSecondaryNavigation={
          sections ? ({ closeDrawer }) => sections(closeDrawer) : undefined
        }
        notifications={
          identity
            ? {
                count: unreadCount(rows),
                expanded: notificationsOpen,
                panel,
                onSelect: () => {
                  if (notificationsOpen) {
                    setNotificationOwner(null);
                    return;
                  }
                  setNotificationOwner({ account: identity, pathname });
                  if (ready && load && !notifications.isFetching && (notifications.isStale || pathname !== "/")) {
                    void notifications.refetch();
                  }
                },
              }
            : undefined
        }
      />
    </header>
  );
}
