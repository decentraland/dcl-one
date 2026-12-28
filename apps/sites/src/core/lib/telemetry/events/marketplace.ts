export type MarketplaceEvents = {
  mk_action_failed: {
    account: "unknown" | "web2" | "web3";
    chain_id: number;
    error_code: string;
    error_name: string;
    flow: "claim_land" | "creator_discount" | "end_sale" | "import_listings" | "issue_copies" | "list_delete" | "list_land_rental" | "list_save" | "make_offer" | "put_on_sale" | "remove_land_rental" | "rent_land" | "save_to_list" | "store_settings";
    reason: "account_changed" | "api_error" | "listing_changed" | "network" | "relay_failed" | "relay_refused" | "service_unavailable" | "timeout" | "tx_pending" | "tx_reverted" | "unknown" | "user_rejected" | "wrong_network";
  };
};
