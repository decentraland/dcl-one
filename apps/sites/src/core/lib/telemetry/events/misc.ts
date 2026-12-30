export type MiscEvents = {
  Click: {
    card?: string;
    click_id?: string;
    clicked_at?: number;
    download_target?: "app_store" | "creator_hub" | "desktop_installer" | "epic" | "google_play";
    event?: "Download";
    mac_arch?: "apple_silicon" | "intel" | "unknown";
    os?: "Android" | "Windows" | "iOS" | "macOS";
    place: "Creator Hub Success Footer" | "Creators Blog" | "Creators Connect" | "Creators Create" | "Creators Faqs" | "Creators Hero" | "Creators Learn" | "Creators Live Scenes" | "Creators Why" | "Download" | "Landing Catch The Vibe" | "Landing Come Hang Out" | "Landing Explore" | "Landing Hero" | "Landing Weekly Rituals" | "come-hang-out" | "come-hang-out-platform-switch" | "download-page" | "landing-hero-epic" | "landing-hero-platform-switch";
    section?: string;
    tab?: string;
    title?: string;
    track_called_at: number;
    track_deferred: boolean;
    track_delivered_at: number;
    utm_campaign?: string;
    utm_content?: string;
    utm_medium?: string;
    utm_org?: string;
    utm_source?: string;
    utm_term?: string;
  };
  "Section Viewed": {
    mobile: boolean;
    section_viewed: "Creators Blog" | "Creators Connect" | "Creators Create" | "Creators Faqs" | "Creators Learn" | "Creators Live Scenes" | "Creators Why";
    track_called_at: number;
    track_deferred: boolean;
    track_delivered_at: number;
  };
  "Shop Added To Cart": {
    cart_size: number;
    category: string;
    contract_address: string;
    item_id: string;
    source: "add_to_cart" | "buy_now";
  };
  "Shop Completed Purchase": {
    checkout_source: "buy_now" | "cart";
    items_count: number;
    payment_type: "credits" | "credits_and_mana" | "mana";
  };
  "Shop Purchase Cancelled": {
    cart_size: number;
    checkout_source: "buy_now" | "cart";
    payment_type: "credits" | "credits_and_mana" | "mana";
    step: string;
  };
  "Shop Purchase Failed": {
    cart_size: number;
    checkout_source: "buy_now" | "cart";
    error_code: "error" | "refused" | "reverted";
    payment_type: "credits" | "credits_and_mana" | "mana";
    step: string;
  };
  "Shop Removed From Cart": {
    cart_size: number;
    contract_address: string;
    item_id: string;
  };
  "Shop Started Checkout": {
    cart_size: number;
    checkout_source: "buy_now" | "cart";
    payment_type: "credits" | "credits_and_mana" | "mana";
  };
  "Shop Viewed Item": {
    category: string;
    contract_address: string;
    for_sale: boolean;
    is_primary: boolean;
    item_id: string;
    rarity: string;
  };
  "Shop Viewed Page": {
    page: string;
  };
  catalyst_schema_drift: {
    issues_count: number;
    kind: string;
  };
  client_error: {
    client_ts: string;
    correlation_id: string;
    engine_build: string;
    error_message: string;
    error_name: string;
    error_source: string;
    error_stack: string;
    ua: string;
    url: string;
  };
  ffw_shop_landing: {
    item_id: string;
    nid: string;
    on_sale: boolean;
  };
  page_not_found: {
    path: string;
    referrer: string;
    spa?: true;
    ua: string;
  };
  place_card_clicked: {
    place_id: string;
  };
  place_list_viewed: {
    category: "art" | "business" | "education" | "fashion" | "featured" | "game" | "music" | "shop" | "social" | "sports" | null;
    count: number;
    search: null | string;
  };
  profile_communities_load_failed: {
    address: string;
  };
  profile_tab_changed: {
    tab: "assets" | "communities" | "creations" | "overview" | "photos" | "places" | "referral-rewards";
  };
  profile_viewed: {
    address: string;
    has_claimed_name: boolean;
    own: boolean;
    source: "fallback" | "live";
  };
  signing_intent_mismatch: {
    intent_kind: "bid" | "ethereumPurchase" | "listing" | "name" | "offerAccept" | "operatorGrant" | "orderCancel" | "purchase" | "rentalListing" | "tradeCancel" | "transfer" | "unknown";
    reason: "account" | "allowedRoot" | "approve" | "call" | "chain" | "checks" | "contract" | "credits" | "domain" | "expiration" | "externalChecks" | "fee" | "fields" | "from" | "intent" | "kind" | "message" | "received" | "sent" | "spent" | "step" | "to" | "types" | "unconfirmed" | "units" | "uses" | "value" | "venue";
    typed_kind: "cancel" | "grant" | "legacy" | "orderCancel" | "purchase" | "rental" | "send" | "trade" | "transfer";
  };
};
