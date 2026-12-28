// from: shop@2d3bf62:app/src/intl/en.json (assetCard.buyNow, itemDetail.becauseYouOwn, itemDetail.savedCount,
//       itemDetail.buyResale, notifyMe.*)

import { hasMessage, t } from "../../discovery/intl";

const LOCAL: Readonly<Record<string, string>> = {
  "assetCard.buyNow": "Buy now",
  "itemDetail.becauseYouOwn": "Because of what you own",
  "itemDetail.savedCount": "{count, plural, one {# person saved this} other {# people saved this}}",
  "itemDetail.favorite": "Save {name}",
  "itemDetail.unfavorite": "Remove {name} from favorites",
  "itemDetail.favoriteFailed": "Couldn't update favorites.",
  "itemDetail.favoriteRetry": "Try again",
  "itemDetail.buyResale": "Buy resale",
  "itemDetail.makeOffer": "Make offer",
  "itemDetail.copyNotForSale": "This copy isn't for sale right now.",
  "itemDetail.noNewCopies": "No new copies are for sale.",
  "itemDetail.fromOwners": "You can buy one from its owners.",
  "itemDetail.notifyHint": "Get notified when it becomes available.",
  "itemDetail.offerOnCopy": "Offers on this item are made on one copy. Pick it from its owners.",
  "itemDetail.similarOnSale": "Similar products on sale",
  "itemDetail.editPrice": "Edit price",
  "itemDetail.resell": "Resell item",
  "itemDetail.resalePrice": "Resale price",
  "itemDetail.viewAllResellers": "View all resellers",
  "itemDetail.viewPurchase": "View purchase",
  "itemDetail.whatYouNeed": "What do I need to buy this?",
  "itemDetail.resaleManaInfo": "About paying in MANA",
  "itemDetail.resaleManaHint": "A resale is paid in MANA, Decentraland's currency, on {network}.",
  "activity.label": "Activity",
  "activity.listings": "Listings",
  "activity.owners": "Owners",
  "activity.offers": "Offers",
  "activity.sortListings": "Sort listings",
  "activity.sortOwners": "Sort owners",
  "activity.sortOffers": "Sort offers",
  "activity.sort.cheapest": "Cheapest",
  "activity.sort.mostExpensive": "Most expensive",
  "activity.sort.issueNumber": "Issue number",
  "activity.sort.latestIssued": "Latest issued",
  "activity.sort.highest": "Highest",
  "activity.sort.newest": "Newest",
  "activity.seller": "Seller",
  "activity.owner": "Owner",
  "activity.bidder": "Bidder",
  "activity.issueNumber": "Issue number",
  "activity.price": "Price",
  "activity.expires": "Expires",
  "activity.expired": "Expired",
  "activity.someListingsMissing": "Some listings could not be loaded.",
  "activity.issuesUnread": "Some issue numbers could not be loaded: those listings are shown last.",
  "activity.issue": "# {issued}",
  "activity.buy": "Buy",
  "activity.viewYours": "Your listing, # {issued}",
  "activity.viewCopy": "View copy # {issued}",
  "activity.showing": "Showing {from}-{to} of {total}",
  "activity.previous": "Previous page",
  "activity.next": "Next page",
  "activity.noListings": "There are no listings yet",
  "activity.noListingsLine": "This item isn't listed for sale right now.",
  "activity.noOwners": "There are no owners yet",
  "activity.noOwnersLine": "Nobody owns this item yet.",
  "activity.noOffers": "There are no offers yet",
  "activity.noOffersLine": "Be the first one to make an offer for this item.",
  "activity.makeOffer": "Make an offer",
  "activity.reviewOffers": "Review offers",
  "notifyMe.signInCta": "Sign in to get notified",
  "notifyMe.lead": "Notify me when available",
  "notifyMe.cta": "Notify me when available",
  "notifyMe.emailLabel": "Email",
  "notifyMe.emailPlaceholder": "you@example.com",
  "notifyMe.subscribedBody": "We'll email you when it's available.",
  "notifyMe.error": "Couldn't save your request. Try again.",
};

export function pdpText(key: string, vars?: Record<string, string | number>): string {
  if (hasMessage(key)) return t(key, vars);
  const local = LOCAL[key];
  if (local == null) return t(key, vars);
  return local.replace(/\{(\w+), plural, one \{([^}]*)\} other \{([^}]*)\}\}/g, (_m, name: string, one: string, other: string) => {
    const n = Number(vars?.[name] ?? 0);
    return (n === 1 ? one : other).replace(/#/g, n.toLocaleString("en-US"));
  }).replace(/\{(\w+)\}/g, (_m, name: string) => String(vars?.[name] ?? ""));
}
