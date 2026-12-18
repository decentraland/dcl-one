import type { SubscriptionGroupKey } from "@/data/lib/account/notifications";

/** The account settings' wording, as decentraland.org's account pages have it. */
export const ACCOUNT_COPY = {
  title: "Account Settings",
  sections: {
    wallets: "Wallets",
    notifications: "Notifications",
    credits: "Credits Settings",
    security: "Security",
    delete: "Delete account",
  },
  /** Said to screen readers when the MANA notice leaves with no dialog on how the order ended (another window ended it). */
  manaOrderEnded: "Your MANA order is no longer pending.",
  receive: {
    action: "Receive",
    description: {
      ethereum: "Send only MANA on the Ethereum network to this address.",
      polygon: "Send only MANA on the Polygon network to this address.",
    },
  },
  logout: "Logout",
  back: "back to Account Settings",
  close: "Close",
  checking: "Checking your session…",
  signedOut: "Sign in to manage your account",
  signIn: "Sign In",
  magicDeletion: {
    cancel: "Cancel",
    signInAgain: "Sign in again to delete this account.",
    magicSignIn: "Sign in with your Magic account again to continue.",
    forbidden: "Magic could not verify this deletion request. Sign in with Magic again before retrying.",
    originRefused: "Account deletion isn't available from this site.",
    walletMismatch: "Your Magic wallet doesn't match the signed-in account. Sign in with the same account and try again.",
    reused: "This deletion request was already sent. Check your Magic account before submitting another request.",
    rateLimited: "Too many deletion requests right now. Try again later.",
    unavailable: "Account deletion isn't available right now.",
    support: "Contact support",
    supportHref: "/help",
    unknown: "The outcome of your deletion request is unknown. Check your Magic account before submitting another request.",
    failed: "Magic could not complete the deletion.",
  },
} as const;

export const SECURITY_COPY = {
  title: "Private Key",
  intro:
    "Your Decentraland account is powered by a self-custodial wallet. Your private key is the master credential that controls this wallet and everything it holds, your MANA, NAMEs, LAND, wearables and emotes.",
  controlTitle: "You are in full control",
  control:
    "Backing up your private key lets you access your wallet from any compatible app, and keeps your assets safe if you ever lose access to your login. With self-custody, this responsibility is yours alone.",
  warningTitle: "Never share your private key",
  warning:
    "Anyone with your private key has full, irreversible control of your account and can move all of your assets. No Decentraland team member will ever ask for it. Store it offline, somewhere only you can reach.",
  reveal:
    "You'll be taken to Magic's secure reveal page in a new tab to view and back up your private key. You must complete sign-in on the Magic site using the same method you used to sign in to Decentraland.",
  revealAction: "Reveal private key",
  unavailable: "Your wallet holds this account's private key. Only an account signed in with Google, Apple, Discord or X reveals it here.",
  /** Magic's hosted reveal page for the Decentraland app: it keys off the Magic session, the same in every environment. */
  revealHref: "https://reveal.magic.link/decentraland",
} as const;

export const DELETE_COPY = {
  title: "Delete Account",
  irreversible:
    "This action is irreversible. All your data will be permanently deleted. To confirm, please type DELETE in the field below and confirm.",
  lostTitle: "The following will be lost forever:",
  lost: {
    profile: { name: "Profile", detail: "Username, Avatar, Bio and Display Name" },
    social: { name: "Social Connections", detail: "Friends and Blocked Users" },
    marketplace: { name: "Marketplace Activity", detail: "Open Listings, Purchase history and offers" },
    credits: { name: "In-Platform Credits", detail: "Any unspent balances or rewards" },
    favorites: { name: "Favorites and History", detail: "Saved Places, recent activity and event RSVPs" },
    notifications: { name: "Notifications & Preferences", detail: "All your settings and notification history" },
  },
  assetsTitle: "On-chain assets at risk",
  assets:
    "Deleting your account may cause you to permanently lose access to your on-chain assets (Wearables, emotes, LAND, etc.). Make sure to export your private key before proceeding.",
  backup: "Go to the Security tab to view and back up your private key before you delete your account.",
  goToSecurity: "Go to security",
  acknowledge: "I have backed up my private key and understand that deleting my account is irreversible.",
  action: "Delete account",
  unavailable: "Only an account signed in with Google, Apple, Discord or X can be deleted here. Sign in with that account to continue.",
  confirmTitle: "Are you sure you want to delete your account?",
  typeLabel: "Type DELETE",
  word: "DELETE",
} as const;

export const NOTIFICATIONS_COPY = {
  title: "Notifications",
  loading: "Loading your notification settings…",
  loadError: "We couldn't load your notification settings. Please try again later.",
  saveError: "We couldn't save your notification settings. Please try again.",
  confirmFirst: "Confirm your email to choose which notifications you get.",
  unmuteFirst: "Turn on email notifications to choose which ones you get.",
  retry: "Try again",
  email: {
    title: "Email Notification",
    label: "Email address",
    placeholder: "Enter Your Email",
    invalid: "Invalid email",
    error: "We couldn't save your email. Please try again.",
    master: "All email notifications",
    confirmed: "confirmed",
    pending: "pending approval",
    withoutEmail:
      "Don't miss any Decentraland notifications when you're AFK! Sign up to receive email notifications and pick & choose which ones you want to get below.",
    withEmail:
      "If you'd like to update your email address, edit it below. Make sure to check for the confirmation email in your inbox afterwards!",
    pendingApproval: "This email address is awaiting confirmation.",
    saved: "Your email settings were saved.",
    resending: "Sending confirmation email…",
    confirmationSent: "Confirmation email sent, check your inbox.",
    confirmedDescription: "Your email has been confirmed.",
    submit: "Save",
    resend: "Resend",
    save: "Save",
  },
} as const;

export const GROUP_LABELS: Record<SubscriptionGroupKey, string> = {
  marketplace: "Marketplace",
  worlds: "Worlds",
  credits: "Marketplace Credits",
  streaming: "In-World Streaming",
  events: "Events",
  rewards: "Giveaway and Rewards",
  dao: "DAO",
  tips: "Tips",
  referral: "Referrals",
};

export const TYPE_LABELS: Record<string, string> = {
  item_sold: "Item Sold",
  bid_accepted: "Bid Accepted",
  bid_received: "Bid Received",
  royalties_earned: "Royalties Earned",
  rental_ended: "LAND Rental Period Ended",
  rental_started: "LAND Rented",
  worlds_access_restored: "World Access Restored",
  worlds_access_restricted: "World Access Restricted Due to Insufficient Storage",
  worlds_missing_resources: "Insufficient World Storage Warning",
  worlds_permission_granted: "World Permissions to Visit/Deploy/Stream Granted",
  worlds_permission_revoked: "World Permissions to Visit/Deploy/Stream Revoked",
  credits_reminder_complete_goals: "Goals Incomplete",
  credits_reminder_claim_credits: "Unclaimed Credits",
  credits_reminder_usage: "Credits About to Expire",
  credits_reminder_do_not_miss_out: "Goals Not Started",
  streaming_key_expired: "Stream Key Expired",
  streaming_key_reset: "Stream Key Reset",
  streaming_key_revoke: "Stream Key Deactivated",
  streaming_place_updated: "Stream Scene Altered",
  streaming_time_exceeded: "Stream Timed Out",
  events_started: "Event Started",
  events_starts_soon: "Event Starts Soon",
  reward_assignment: "Free Item Received",
  reward_campaign_out_of_funds: "Giveaway Campaign Out of Funds",
  reward_campaign_out_of_stock: "Giveaway Campaign Out of Stock",
  governance_announcement: "New DAO Announcement",
  governance_authored_proposal_finished: "Voting Ended on Your Proposal",
  governance_coauthor_requested: "Request to Co-Author a Proposal Received",
  governance_new_comment_on_project_update: "New Comment on Your Project Update",
  governance_new_comment_on_proposal: "New Comment on Your Proposal",
  governance_proposal_enacted: "Proposal Enacted",
  governance_voting_ended_voter: "Voting Ended on a Proposal You Voted On",
  tip_received: "Tip Received",
  referral_invited_users_accepted: "Referral Completed",
  referral_new_tier_reached: "Referral Reward Unlocked",
};

export const CREDITS_COPY = {
  title: "Marketplace Credits Program",
  statusLabel: "Status:",
  status: { enrolled: "Enrolled", opted_out: "Opted Out", not_registered: "Not Registered" },
  description: "Earn weekly credits by completing in-world goals.",
  learnMore: "Learn more",
  learnMoreHref: "/docs/player/decentraland-in-world/earning-rewards/#weekly-marketplace-credits-rewards",
  loadError: "We couldn't load your credits status. Please try again later.",
  retry: "Try again",
  join: "Join Program",
  leave: "Leave Program",
  confirmTitle: "Leave Marketplace Credits?",
  confirmDescription: "You'll stop earning weekly credits. You can rejoin at any time.",
  cancel: "Cancel",
  close: "Close",
  confirm: "Leave Program",
} as const;
