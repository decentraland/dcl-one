export type MiscEvents = {
  "Accept bid": {
    app_env: "dev" | "prod";
    bidId: string;
    is_signed_in: boolean;
    network: "amoy" | "polygon";
    session_id: string;
  };
  "Archive Bid": {
    app_env: "dev" | "prod";
    bidId: string;
    is_signed_in: boolean;
    network: "amoy" | "polygon";
    price: string;
    session_id: string;
  };
  "Asset click": {
    app_env: "dev" | "prod";
    id: string;
    is_signed_in: boolean;
    network: "amoy" | "polygon";
    section: string;
    session_id: string;
  };
  "Bid Emote": {
    app_env: "dev" | "prod";
    category: string;
    is_signed_in: boolean;
    network: "amoy" | "polygon";
    price: number;
    session_id: string;
  };
  "Bid Ens": {
    app_env: "dev" | "prod";
    category: string;
    is_signed_in: boolean;
    network: "amoy" | "polygon";
    price: number;
    session_id: string;
  };
  "Bid Estate": {
    app_env: "dev" | "prod";
    category: string;
    is_signed_in: boolean;
    network: "amoy" | "polygon";
    price: number;
    session_id: string;
  };
  "Bid Parcel": {
    app_env: "dev" | "prod";
    category: string;
    is_signed_in: boolean;
    network: "amoy" | "polygon";
    price: number;
    session_id: string;
  };
  "Bid Wearable": {
    app_env: "dev" | "prod";
    category: string;
    is_signed_in: boolean;
    network: "amoy" | "polygon";
    price: number;
    session_id: string;
  };
  "Buy Name Success": {
    app_env: "dev" | "prod";
    crossChain: boolean;
    is_signed_in: boolean;
    name: string;
    network: "amoy" | "polygon";
    payment_method: string;
    session_id: string;
    txHash: null | string;
  };
  "Cancel Sale Emote": {
    app_env: "dev" | "prod";
    category: string;
    is_signed_in: boolean;
    network: "amoy" | "polygon";
    price: null | string;
    session_id: string;
    tokenId: string;
  };
  "Cancel Sale Ens": {
    app_env: "dev" | "prod";
    category: string;
    is_signed_in: boolean;
    network: "amoy" | "polygon";
    price: null | string;
    session_id: string;
    tokenId: string;
  };
  "Cancel Sale Estate": {
    app_env: "dev" | "prod";
    category: string;
    is_signed_in: boolean;
    network: "amoy" | "polygon";
    price: null | string;
    session_id: string;
    tokenId: string;
  };
  "Cancel Sale Parcel": {
    app_env: "dev" | "prod";
    category: string;
    is_signed_in: boolean;
    network: "amoy" | "polygon";
    price: null | string;
    session_id: string;
    tokenId: string;
  };
  "Cancel Sale Wearable": {
    app_env: "dev" | "prod";
    category: string;
    is_signed_in: boolean;
    network: "amoy" | "polygon";
    price: null | string;
    session_id: string;
    tokenId: string;
  };
  "Cancel bid": {
    app_env: "dev" | "prod";
    bidId: string;
    is_signed_in: boolean;
    network: "amoy" | "polygon";
    session_id: string;
  };
  "Catalog Search": {
    app_env: "dev" | "prod";
    is_signed_in: boolean;
    network: "amoy" | "polygon";
    results: Record<string, unknown>[];
    search: string;
    session_id: string;
  };
  "Change Network": {
    app_env: "dev" | "prod";
    from_chain_id: number;
    is_signed_in: boolean;
    network: "amoy" | "polygon";
    session_id: string;
    to_chain_id: number;
  };
  "Claim Land Rental": {
    app_env: "dev" | "prod";
    is_signed_in: boolean;
    network: "amoy" | "polygon";
    nftId: string;
    rentalId: string;
    session_id: string;
  };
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
  "Click checkout name": {
    app_env: "dev" | "prod";
    is_signed_in: boolean;
    name: string;
    network: "amoy" | "polygon";
    payment_method: string;
    session_id: string;
    use_credits: boolean;
  };
  "Click on Buy NFT With Crypto": {
    app_env: "dev" | "prod";
    is_signed_in: boolean;
    network: "amoy" | "polygon";
    session_id: string;
  };
  "Click on buy with crypto": {
    app_env: "dev" | "prod";
    category: null | string;
    contract_address: string;
    is_signed_in: boolean;
    network: "amoy" | "polygon";
    session_id: string;
    token_id: null | string;
    transaction_type: string;
  };
  "Connect Wallet": {
    app_env?: "dev" | "prod";
    is_signed_in?: boolean;
    network?: "amoy" | "polygon";
    providerType?: string;
    session_id?: string;
  };
  "Create List": {
    app_env: "dev" | "prod";
    is_signed_in: boolean;
    list: Record<string, unknown>;
    network: "amoy" | "polygon";
    session_id: string;
  };
  "Delete Account Failure": {
    error: string;
  };
  "Delete Account Request": Record<string, never>;
  "Delete Account Success": Record<string, never>;
  "Explore all trending wearables": {
    app_env: "dev" | "prod";
    is_signed_in: boolean;
    network: "amoy" | "polygon";
    session_id: string;
  };
  "Init Preview": {
    app_env: "dev" | "prod";
    is_signed_in: boolean;
    mode: "avatar";
    network: "amoy" | "polygon";
    session_id: string;
  };
  "Load more": {
    app_env: "dev" | "prod";
    is_signed_in: boolean;
    network: "amoy" | "polygon";
    page: number;
    session_id: string;
  };
  Login: {
    providerType?: string;
    restoreSession: boolean;
  };
  "Max Estate Size Changed": {
    app_env: "dev" | "prod";
    is_signed_in: boolean;
    network: "amoy" | "polygon";
    session_id: string;
    value: string;
  };
  "Max Price Changed": {
    app_env: "dev" | "prod";
    is_signed_in: boolean;
    network: "amoy" | "polygon";
    session_id: string;
    value: string;
  };
  "Min Estate Size Changed": {
    app_env: "dev" | "prod";
    is_signed_in: boolean;
    network: "amoy" | "polygon";
    session_id: string;
    value: string;
  };
  "Min Price Changed": {
    app_env: "dev" | "prod";
    is_signed_in: boolean;
    network: "amoy" | "polygon";
    session_id: string;
    value: string;
  };
  "Open BUY MANA modal": {
    app_env?: "dev" | "prod";
    is_signed_in?: boolean;
    network?: "amoy" | "polygon";
    session_id?: string;
  };
  "Pick Item": {
    app_env: "dev" | "prod";
    is_signed_in: boolean;
    item: Record<string, unknown>;
    network: "amoy" | "polygon";
    session_id: string;
  };
  "Publish Emote": {
    app_env: "dev" | "prod";
    category: string;
    is_signed_in: boolean;
    network: "amoy" | "polygon";
    price: number;
    session_id: string;
    tokenId: string;
  };
  "Publish Ens": {
    app_env: "dev" | "prod";
    category: string;
    is_signed_in: boolean;
    network: "amoy" | "polygon";
    price: number;
    session_id: string;
    tokenId: string;
  };
  "Publish Estate": {
    app_env: "dev" | "prod";
    category: string;
    is_signed_in: boolean;
    network: "amoy" | "polygon";
    price: number;
    session_id: string;
    tokenId: string;
  };
  "Publish Parcel": {
    app_env: "dev" | "prod";
    category: string;
    is_signed_in: boolean;
    network: "amoy" | "polygon";
    price: number;
    session_id: string;
    tokenId: string;
  };
  "Publish Wearable": {
    app_env: "dev" | "prod";
    category: string;
    is_signed_in: boolean;
    network: "amoy" | "polygon";
    price: number;
    session_id: string;
    tokenId: string;
  };
  "Purchase Cancelled": {
    amount: null | number;
    gateway: string;
    id: string;
    network: "ETHEREUM" | "MATIC";
    status: "cancelled";
    txHash: null | string;
  };
  "Purchase Complete": {
    amount: null | number;
    app_env?: "dev" | "prod";
    gateway: string;
    id: string;
    is_signed_in?: boolean;
    network: string;
    session_id?: string;
    status: "complete";
    txHash: null | string;
  };
  "Purchase Failed": {
    amount: null | number;
    gateway: string;
    id: string;
    network: "ETHEREUM" | "MATIC";
    status: "failed";
    txHash: null | string;
  };
  "Purchase Refunded": {
    amount: null | number;
    gateway: string;
    id: string;
    network: "ETHEREUM" | "MATIC";
    status: "refunded";
    txHash: null | string;
  };
  "Purchase Started": {
    app_env?: "dev" | "prod";
    gateway: string;
    id: string;
    is_signed_in?: boolean;
    network: string;
    session_id?: string;
    status: "pending";
  };
  "Search Result": {
    app_env: "dev" | "prod";
    collections: string[];
    is_signed_in: boolean;
    items: string[];
    network: "amoy" | "polygon";
    searchTerm: string;
    session_id: string;
  };
  "Search Result Clicked": {
    app_env: "dev" | "prod";
    collection_id?: string;
    is_signed_in: boolean;
    item_id?: string;
    item_position: number;
    network: "amoy" | "polygon";
    searchTerm: string;
    session_id: string;
  };
  "Search all results": {
    app_env: "dev" | "prod";
    is_signed_in: boolean;
    network: "amoy" | "polygon";
    searchTerm: string;
    session_id: string;
  };
  "Section Viewed": {
    mobile: boolean;
    section_viewed: "Creators Blog" | "Creators Connect" | "Creators Create" | "Creators Faqs" | "Creators Learn" | "Creators Live Scenes" | "Creators Why";
    track_called_at: number;
    track_deferred: boolean;
    track_delivered_at: number;
  };
  "Set Avatar Name": {
    alias: string;
    app_env: "dev" | "prod";
    is_signed_in: boolean;
    network: "amoy" | "polygon";
    session_id: string;
  };
  "Shop Abandoned Sale": {
    app_env: "dev" | "prod";
    is_signed_in: boolean;
    last_step: "form" | "pick" | "review";
    network: "amoy" | "polygon";
    reason: string;
    session_id: string;
    source: string;
  };
  "Shop Added To Cart": {
    app_env: "dev" | "prod";
    cart_size: number;
    cart_value_usd: number;
    category: null | string;
    contract_address: string;
    is_primary: boolean;
    is_signed_in: boolean;
    item_id: null | string;
    network: "amoy" | "polygon";
    price_credits: null | number;
    price_usd: null | number;
    session_id: string;
    source: string;
  };
  "Shop Added To Favorites": {
    app_env: "dev" | "prod";
    category: null | string;
    contract_address: string;
    favorites_size: number;
    is_primary: boolean;
    is_signed_in: boolean;
    item_id: null | string;
    network: "amoy" | "polygon";
    price_credits: null | number;
    price_usd: null | number;
    session_id: string;
    source: null | string;
  };
  "Shop Applied Filter": {
    app_env: "dev" | "prod";
    filters: Record<string, unknown>;
    is_signed_in: boolean;
    network: "amoy" | "polygon";
    result_count: number;
    session_id: string;
  };
  "Shop Buy Credits Cancelled": {
    app_env: "dev" | "prod";
    is_signed_in: boolean;
    network: "amoy" | "polygon";
    order_id: null | string;
    provider: string;
    session_id: string;
    step?: string;
  };
  "Shop Buy Credits Pending": {
    app_env: "dev" | "prod";
    is_signed_in: boolean;
    network: "amoy" | "polygon";
    pack_usd: null;
    session_id: string;
    step: string;
  };
  "Shop Buy Credits Prompted": {
    app_env: "dev" | "prod";
    credits_balance: null | number;
    credits_needed: null | number;
    from: "cart_checkout" | "item_checkout";
    is_signed_in: boolean;
    network: "amoy" | "polygon";
    session_id: string;
    shortfall: number;
  };
  "Shop Clicked Item": {
    app_env: "dev" | "prod";
    contract_address: string;
    is_signed_in: boolean;
    item_id: null | string;
    network: "amoy" | "polygon";
    position: null | number;
    price_credits: number;
    session_id: string;
    source: string;
  };
  "Shop Completed Buy Credits": {
    app_env: "dev" | "prod";
    credits: null | number;
    is_signed_in: boolean;
    network: "amoy" | "polygon";
    order_id: string;
    pack_usd: null;
    provider: string;
    session_id: string;
  };
  "Shop Completed Purchase": {
    app_env: "dev" | "prod";
    is_primary: boolean;
    is_signed_in: boolean;
    items: Record<string, unknown>[];
    network: "amoy" | "polygon";
    outfit_ids: null | string[];
    partial: boolean;
    payment_type: "credits" | "credits_and_mana" | "mana";
    purchase_type: string;
    session_id: string;
    settlement: "pending" | "registered" | null;
    transaction_hash: null | string;
    units_from_outfit: number;
    value_credits: null | number;
    value_mana: null | number;
    value_usd: null | number;
  };
  "Shop Created Sale": {
    app_env: "dev" | "prod";
    capped: boolean;
    collections: number;
    discount_pct: number;
    duration_h: number;
    is_signed_in: boolean;
    network: "amoy" | "polygon";
    sale_id: string;
    scheduled: false;
    session_id: string;
    source: string;
  };
  "Shop Listed Item": {
    app_env: "dev" | "prod";
    contract_address: string;
    is_primary: boolean;
    is_signed_in: boolean;
    item_id: string;
    listing_type: string;
    network: "amoy" | "polygon";
    price_credits: number;
    price_usd: number;
    session_id: string;
  };
  "Shop Listing Failed": {
    app_env: "dev" | "prod";
    error_code: "account_changed" | "api_error" | "listing_changed" | "network" | "relay_failed" | "relay_refused" | "service_unavailable" | "timeout" | "tx_pending" | "tx_reverted" | "unknown" | "user_rejected" | "wrong_network";
    is_signed_in: boolean;
    listing_type: string;
    network: "amoy" | "polygon";
    session_id: string;
  };
  "Shop Migrated Listing": {
    app_env: "dev" | "prod";
    contract_address: string;
    is_signed_in: boolean;
    item_id: null | string;
    network: "amoy" | "polygon";
    new_price_credits: number;
    new_price_usd: number;
    session_id: string;
  };
  "Shop Network Switch Requested": {
    app_env: "dev" | "prod";
    from_chain_id: number;
    is_signed_in: boolean;
    network: "amoy" | "polygon";
    session_id: string;
    to_chain_id: number;
  };
  "Shop Outfit Added To Cart": {
    app_env: "dev" | "prod";
    is_signed_in: boolean;
    items_added: number;
    items_skipped_in_cart: number;
    items_skipped_own: number;
    items_skipped_unavailable: number;
    network: "amoy" | "polygon";
    outfit_id: string;
    session_id: string;
    total_credits: number;
  };
  "Shop Outfit Published": {
    app_env: "dev" | "prod";
    is_signed_in: boolean;
    item_count: number;
    network: "amoy" | "polygon";
    outfit_id: string;
    session_id: string;
  };
  "Shop Outfit Viewed": {
    app_env: "dev" | "prod";
    is_signed_in: boolean;
    item_count: number;
    network: "amoy" | "polygon";
    outfit_id: string;
    session_id: string;
  };
  "Shop Preview Renderer Fallback": {
    app_env: "dev" | "prod";
    is_signed_in: boolean;
    network: "amoy" | "polygon";
    preview_id: null;
    reason: "bevy-failed" | "no-webgl" | "unity-failed";
    session_id: string;
  };
  "Shop Purchase Cancelled": {
    app_env: "dev" | "prod";
    cart_size: number;
    error_code: string;
    is_signed_in: boolean;
    network: "amoy" | "polygon";
    partial: boolean;
    session_id: string;
    step: string;
    value_usd: null | number;
  };
  "Shop Purchase Failed": {
    app_env: "dev" | "prod";
    cart_size: number;
    error_code: "account_changed" | "api_error" | "dropped" | "listing_changed" | "network" | "refused" | "relay_failed" | "relay_refused" | "reverted" | "service_unavailable" | "timeout" | "tx_pending" | "tx_reverted" | "unknown" | "user_rejected" | "wrong_network";
    is_signed_in: boolean;
    network: "amoy" | "polygon";
    partial: boolean;
    session_id: string;
    step: string;
    value_usd: null | number;
  };
  "Shop Redirected To Stripe": {
    app_env: "dev" | "prod";
    credits: number;
    is_signed_in: boolean;
    network: "amoy" | "polygon";
    order_id: string;
    pack_usd: number;
    session_id: string;
  };
  "Shop Removed From Cart": {
    app_env: "dev" | "prod";
    cart_size: number;
    is_signed_in: boolean;
    item_id: null | string;
    network: "amoy" | "polygon";
    session_id: string;
  };
  "Shop Removed From Favorites": {
    app_env: "dev" | "prod";
    favorites_size: number;
    is_signed_in: boolean;
    item_id: null | string;
    network: "amoy" | "polygon";
    session_id: string;
    source: null | string;
  };
  "Shop Reviewed Sale": {
    app_env: "dev" | "prod";
    capped: boolean;
    discount_pct: number;
    duration_h: number;
    is_signed_in: boolean;
    network: "amoy" | "polygon";
    scheduled: false;
    session_id: string;
    source: string;
  };
  "Shop Search Suggestion Clicked": {
    app_env: "dev" | "prod";
    contract_address?: string;
    facet_key?: string;
    facet_kind?: string;
    is_signed_in: boolean;
    item_id?: string;
    network: "amoy" | "polygon";
    position: number;
    query: string;
    section: string;
    session_id: string;
    type: string;
    via: "click" | "keyboard";
  };
  "Shop Searched": {
    app_env: "dev" | "prod";
    is_signed_in: boolean;
    network: "amoy" | "polygon";
    query: string;
    result_count: number;
    session_id: string;
  };
  "Shop Signed In": {
    app_env: "dev" | "prod";
    is_new_user: boolean;
    is_signed_in: boolean;
    method: "magic" | "wallet";
    network: "amoy" | "polygon";
    session_id: string;
  };
  "Shop Signed Out": {
    app_env: "dev" | "prod";
    is_signed_in: boolean;
    network: "amoy" | "polygon";
    session_id: string;
  };
  "Shop Started Buy Credits": {
    app_env: "dev" | "prod";
    credits: number;
    is_signed_in: boolean;
    network: "amoy" | "polygon";
    pack_usd: number;
    provider: string;
    session_id: string;
  };
  "Shop Started Checkout": {
    app_env: "dev" | "prod";
    cart_size: number;
    cart_value_credits: null | number;
    cart_value_usd: null | number;
    checkout_source: "cart" | "item_page";
    has_sufficient_credits?: boolean;
    is_signed_in: boolean;
    network: "amoy" | "polygon";
    session_id: string;
  };
  "Shop Started Sale": {
    app_env: "dev" | "prod";
    collections_available: number;
    is_signed_in: boolean;
    network: "amoy" | "polygon";
    preselected: boolean;
    session_id: string;
    source: string;
  };
  "Shop Transferred Item": {
    app_env: "dev" | "prod";
    contract_address: string;
    is_signed_in: boolean;
    network: "amoy" | "polygon";
    session_id: string;
    token_id: string;
  };
  "Shop Tried On Outfit": {
    app_env: "dev" | "prod";
    cart_size: number;
    cart_value_credits: number;
    emotes: number;
    is_signed_in: boolean;
    network: "amoy" | "polygon";
    session_id: string;
    wearables: number;
  };
  "Shop Viewed Item": {
    app_env: "dev" | "prod";
    category: string;
    contract_address: string;
    for_sale: boolean;
    is_primary: boolean;
    is_signed_in: boolean;
    is_smart: boolean;
    item_id: null | string;
    network: "amoy" | "polygon";
    price_credits: number;
    price_usd: number;
    rarity: string;
    session_id: string;
    token_id: null | string;
    trade_id: null | string;
  };
  "Shop Viewed Page": {
    app_env: "dev" | "prod";
    is_signed_in: boolean;
    network: "amoy" | "polygon";
    page: string;
    session_id: string;
  };
  "Subscribe Newsletter": Record<string, never>;
  "Transaction Failed": {
    app_env: "dev" | "prod";
    is_signed_in: boolean;
    network: "amoy" | "polygon";
    session_id: string;
  };
  "Transfer NFT Emote": {
    app_env: "dev" | "prod";
    category: string;
    is_signed_in: boolean;
    network: "amoy" | "polygon";
    session_id: string;
    tokenId: string;
  };
  "Transfer NFT Ens": {
    app_env: "dev" | "prod";
    category: string;
    is_signed_in: boolean;
    network: "amoy" | "polygon";
    session_id: string;
    tokenId: string;
  };
  "Transfer NFT Wearable": {
    app_env: "dev" | "prod";
    category: string;
    is_signed_in: boolean;
    network: "amoy" | "polygon";
    session_id: string;
    tokenId: string;
  };
  Unauthorize: {
    app_env: "dev" | "prod";
    authorization: Record<string, unknown>;
    is_signed_in: boolean;
    network: "amoy" | "polygon";
    session_id: string;
  };
  "Unified Dropdown Menu Balance Click": {
    app_env?: "dev" | "prod";
    is_signed_in?: boolean;
    network: string;
    session_id?: string;
  };
  "Unified Dropdown Menu Display": {
    app_env?: "dev" | "prod";
    is_signed_in?: boolean;
    network?: "amoy" | "polygon";
    session_id?: string;
    track_uuid: string;
  };
  "Unified Dropdown Menu Item Click": {
    track_uuid?: string;
    type: string;
    url?: string;
  };
  "Unified Dropdown Menu Sign In": {
    app_env: "dev" | "prod";
    is_signed_in: boolean;
    network: "amoy" | "polygon";
    session_id: string;
  };
  "Unified Dropdown Menu Sign Out": {
    app_env?: "dev" | "prod";
    is_signed_in?: boolean;
    network?: "amoy" | "polygon";
    session_id?: string;
    track_uuid?: string;
  };
  "Unpick Item": {
    app_env: "dev" | "prod";
    is_signed_in: boolean;
    item: Record<string, unknown>;
    network: "amoy" | "polygon";
    session_id: string;
  };
  "Update List": {
    app_env: "dev" | "prod";
    is_signed_in: boolean;
    list: Record<string, unknown>;
    network: "amoy" | "polygon";
    session_id: string;
  };
  "Upsert Land Rental": {
    app_env: "dev" | "prod";
    assetType: "estate" | "parcel";
    experiesAt: number;
    is_signed_in: boolean;
    network: "amoy" | "polygon";
    nftId: string;
    operation: "create" | "edit";
    periods: string;
    pricePerDay: string;
    rentalId: string;
    session_id: string;
  };
  balance: {
    trackingId?: string;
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
  download_started: {
    arch: "amd64" | "arm64";
    auth_state: "anonymous" | "authenticated";
    click_id?: string;
    download_target: "desktop_installer";
    href: string;
    mac_arch?: "apple_silicon" | "intel" | "unknown";
    ms_since_click?: number;
    os: "Windows" | "macOS";
    place?: "download-success-footer";
    revisit: number;
    started_at: number;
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
  ffw_shop_landing: {
    item_id: string;
    nid: string;
    on_sale: boolean;
  };
  my_assets: {
    trackingId?: string;
    url: string;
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
  profile: {
    trackingId?: string;
    url: string;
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
  settings: {
    trackingId?: string;
    url: string;
  };
  sign_in: {
    trackingId?: string;
  };
  sign_out: {
    trackingId?: string;
  };
  signing_intent_mismatch: {
    intent_kind: "bid" | "ethereumPurchase" | "listing" | "name" | "offerAccept" | "operatorGrant" | "orderCancel" | "purchase" | "rentalListing" | "tradeCancel" | "transfer" | "unknown";
    reason: "account" | "allowedRoot" | "approve" | "call" | "chain" | "checks" | "contract" | "credits" | "domain" | "expiration" | "externalChecks" | "fee" | "fields" | "from" | "intent" | "kind" | "message" | "received" | "sent" | "spent" | "step" | "to" | "types" | "unconfirmed" | "units" | "uses" | "value" | "venue";
    typed_kind: "cancel" | "grant" | "legacy" | "orderCancel" | "purchase" | "rental" | "send" | "trade" | "transfer";
  };
  wallet: {
    trackingId?: string;
    url: string;
  };
};
