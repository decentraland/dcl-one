// from: marketplace@f3956826:webapp/src/components/EstateUpgradeWarning/EstateUpgradeWarning.tsx
// Copyright 2020 Metaverse Holdings Ltd. Licensed under the Apache License, Version 2.0.
import { Alert } from "@dcl/one-ui";
import type { NftResult } from "@catalyst-api/market/NftResult";
import { landData } from "@shop/land/api";
import { isEstateListingAffectedByUpgrade } from "@shop/land/estate";

export function EstateUpgradeWarning({ result, listingCreatedAt, isOwnListing, className }: { result: NftResult; listingCreatedAt: number | null | undefined; isOwnListing: boolean; className?: string }) {
  const d = landData(result);
  if (d.kind !== "estate" || !isEstateListingAffectedByUpgrade(d.size, listingCreatedAt)) return null;
  return (
    <Alert tone="warning" role="alert" className={className}>
      {isOwnListing ? "This listing is no longer available. You need to recreate it." : "This listing is no longer available. The seller needs to recreate it."}
    </Alert>
  );
}
