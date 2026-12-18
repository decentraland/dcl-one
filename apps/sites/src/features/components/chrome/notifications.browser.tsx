import "@dcl/one-ui/foundations/colors/colors.css";
import "@dcl/one-ui/foundations/spacing/spacing.css";
import "@dcl/one-ui/foundations/layout/layout.css";
import "@dcl/one-ui/apps/sites/inter.css";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { NavBar, SitesNotificationsDialog, decentralandPublicNavSections, notificationMedia, type NavBarLinkProps } from "@dcl/one-ui";
import { notificationBody, notificationImage, notificationTitle } from "@web-core/notifications/notificationsView";
import styles from "./SitesTopBar.module.css";

document.body.style.margin = "0";
document.body.style.minHeight = "100vh";
document.body.style.background = "var(--dcl-bg-page)";
const { desktop, mobile } = decentralandPublicNavSections("shop", "/shop", { search: "", marketplaceEligible: true });

function Link({ href, children, ...props }: NavBarLinkProps) {
  return <a href={href} {...props}>{children}</a>;
}

// A stand-in profile picture, drawn here so the page needs no network.
const avatar = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48"><circle cx="24" cy="24" r="24" fill="#ff4bed"/><circle cx="24" cy="20" r="9" fill="#fcd9b6"/><rect x="11" y="31" width="26" height="14" rx="7" fill="#fcd9b6"/></svg>')}`;

const rows = [
  { id: "1", type: "social_service_friendship_request", image: avatar, title: "Friend request received!", description: "Mojito wants to be your friend.", time: "Now", unread: true },
  { id: "2", type: "credits_on_demand_granted", standalone: true, title: "Credits added to your account", description: "You received 10 Credits. They never expire: spend them in the Shop.", time: "23m", unread: true, href: "/shop" },
  { id: "3", type: "governance_announcement", standalone: true, title: "New governance announcement", description: "A new proposal is open for voting.", time: "5d", unread: false },
];
// Figma's sample list: the same friend request three times, the first two unread.
const figmaRows = [1, 2, 3].map((n) => ({
  id: `f${n}`,
  type: "social_service_friendship_request",
  image: avatar,
  title: "Friend Request Received!",
  description: "Mojito wants to be your friend.",
  time: "Now",
  unread: n < 3,
  href: "/social",
}));

// Every Credits notification dcl-one writes, with the metadata the backend stores (`#credits`), drawn the way
// SitesTopBar maps a notification to a row.
const creditsRows = (
  [
    ["credits_on_demand_granted", { creditsGranted: 10, title: "Credits added to your account", description: "You received 10 Credits. They never expire: spend them in the Shop." }],
    ["credits_on_demand_granted", { creditsGranted: 100, studioName: "Pixel Forge", title: "A gift from Pixel Forge", description: "Pixel Forge gifted you 100 Credits. They never expire: spend them in the Shop." }],
    ["credits_goal_completed", { goalId: "take-photo", creditsObtained: 40, title: "Weekly Goal Completed!", description: "Claim your Credits to unlock them" }],
    ["credits_reminder_do_not_miss_out", {}],
    ["credits_reminder_complete_goals", {}],
    ["credits_reminder_claim_credits", {}],
    ["credits_reminder_usage", {}],
    ["credits_reminder_usage_24_hours", {}],
  ] as const
).map(([type, metadata], index) => {
  const n = { id: `c${index}`, type, address: "0x1", timestamp: 0, read: index > 2, created_at: "", updated_at: "", metadata: { ...metadata } };
  return {
    id: n.id,
    type,
    title: notificationTitle(n),
    description: notificationBody(n),
    time: `${index + 1}h`,
    unread: !n.read,
    ...notificationMedia(type, notificationImage(n)),
  };
});

// The signed-in bar as SitesTopBar composes it on a Shop page, with the bell's panel open: anchored to the bell, as on
// every Sites page. `#empty` draws the panel with no notifications, `#figma` with Figma's sample list, `#closed` starts with the panel closed.
function Fixture() {
  const [open, setOpen] = useState(location.hash !== "#closed");
  const [failed, setFailed] = useState(location.hash === "#error");
  const [read, setRead] = useState<string[]>([]);
  const sample =
    location.hash === "#long" ? Array.from({ length: 50 }, (_, i) => ({ ...rows[i % rows.length], id: String(i) })) :
    location.hash === "#empty" || failed ? [] : location.hash === "#figma" ? figmaRows : location.hash === "#credits" ? creditsRows : rows;
  const items = sample.map(row => ({ ...row, unread: row.unread && !read.includes(row.id) }));
  return (
    <header aria-label="Decentraland" className={styles.root}>
      <NavBar
        sections={desktop}
        mobileSections={mobile}
        account={{ address: "0x0000000000000000000000000000000000000001", name: "Fixture" }}
        notifications={{
          count: items.filter(row => row.unread).length,
          expanded: open,
          onSelect: () => setOpen((value) => !value),
          panel: open ? (
            <SitesNotificationsDialog
              presentation="popover"
              onClose={() => setOpen(false)}
              state={failed ? "error" : "ready"}
              pageLimit={50}
              rows={items}
              onRetry={() => setFailed(false)}
              onMarkRead={(ids) => setRead(previous => [...previous, ...ids])}
              Link={Link}
            />
          ) : null,
        }}
      />
    </header>
  );
}

createRoot(document.getElementById("root")!).render(<Fixture />);
