// from: shop@2d3bf62:app/src/pages/StoreSettings.tsx, app/src/pages/StoreSettings.styles.ts, app/src/styles/field.styles.ts,
//       app/src/lib/creator-covers.ts (the template covers, vendored in ./assets/creator-covers), app/src/intl/en.json
//       (storeSettings.*); marketplace@3bf3662f:webapp/src/components/StoreSettings,
//       webapp/src/modules/store/{actions,sagas}.ts (FETCH_STORE, UPDATE_STORE); catalyrst-v2 ui3/src/marketplace/pages/MkStoreSettingsEditor.tsx
// Copyright 2020 Metaverse Holdings Ltd. (marketplace), Apache-2.0.
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { useLinkClickHandler, useLocation, useNavigate } from "react-router";

import { ShopStoreSettingsForm, ShopStoreSettingsPage, type ShopStoreCover, type ShopStoreLinkField } from "@dcl/one-ui";
import { invalidateShopQueries, keyOf } from "@shop/discovery/queryCache";
import { shopPath } from "@shop/route-pages";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { EnsureQueryClient, LoadFailure, Loading, useWrite, WriteStatus } from "../../market/components/kit";
import { useStore } from "../hooks";
import { ShopSignInPanel } from "./SellerSignIn";
import "./sellerpages.css";
import { draftFromStore, isValidLink, LINK_PREFIX, LINK_TYPES, type LinkType, type StoreDraft } from "@shop/market/creatorStore";
import { saveStore, templateHash } from "../lib/store";

const MAX_COVER_BYTES = 1_000_000;
const ALLOWED_IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp"];

const TEMPLATE_MODULES: Record<string, string> = import.meta.glob("./assets/creator-covers/template-cover-*.{jpeg,jpg,png,webp}", { eager: true, query: "?url", import: "default" });
export const COVER_TEMPLATES = Object.entries(TEMPLATE_MODULES)
  .sort(([a], [b]) => a.localeCompare(b))
  .map(([path, url]) => ({ name: path.split("/").pop()!, url }));

/** The key of the creator's own uploaded cover among the tiles; template keys are file names, which never match it. */
const CUSTOM_COVER = "custom";

type CustomCover = { url: string; name: string; hash: string; size?: number };

const LABEL: Record<LinkType, string> = { website: "Website", twitter: "Twitter handle", discord: "Discord invite ID", facebook: "Facebook handle" };

function mb(bytes: number): string {
  return `${(bytes / 1_000_000).toLocaleString("en-US", { maximumFractionDigits: 2 })}MB`;
}

export function StoreSettingsForm({ address, initial, templates = COVER_TEMPLATES }: { address: string; initial: StoreDraft; templates?: { name: string; url: string }[] }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const { host } = useShopWallet();
  const [draft, setDraft] = useState<StoreDraft>(initial);
  const [base, setBase] = useState<StoreDraft>(initial);
  // The creator's own picture, with the size it was read at: a saved store's cover has none to check.
  const [customCover, setCustomCover] = useState<CustomCover | null>(initial.cover ? { url: initial.cover, name: initial.coverName, hash: initial.coverHash } : null);
  // The cover the creator chose on this page (a template's name or CUSTOM_COVER); until then the saved one is recognised.
  const [chosen, setChosen] = useState<string | null>(null);
  // The upload being read, if any: a later choice or upload drops it, so a late read never replaces a newer choice.
  const reads = useRef(0);
  const [reading, setReading] = useState(false);
  // Why the latest picture the creator gave was not taken: a type the Shop does not keep, or a failed read.
  const [uploadError, setUploadError] = useState<"type" | "read" | null>(null);
  const [templateHashes, setTemplateHashes] = useState<Record<string, string>>({});
  const write = useWrite(false, { flow: "store_settings" });
  // A save leaves the store read before it out of date: in the Shop's own cache at once, for the creator and collection
  // pages, and here once this page is gone, which would read it again otherwise. Dropped, not refreshed: if reading it
  // again failed, the form would open with the store from before the save.
  const saved = useRef(false);
  useEffect(() => () => void (saved.current && qc.removeQueries({ queryKey: ["store", address.toLowerCase()] })), [qc, address]);

  useEffect(() => {
    let cancelled = false;
    Promise.all(templates.map(async (tpl) => [tpl.name, await templateHash(tpl.url)] as const)).then(
      (pairs) => !cancelled && setTemplateHashes(Object.fromEntries(pairs)),
      () => {},
    );
    return () => {
      cancelled = true;
    };
  }, [templates]);

  // A saved store's template cover, by its bytes' hash alone: a saved cover's name is its content address, and a
  // picture of the creator's own may have been uploaded under a template's file name.
  const savedTemplate = useMemo(
    () => (initial.coverHash ? templates.find((tpl) => templateHashes[tpl.name] === initial.coverHash)?.name : undefined),
    [initial.coverHash, templateHashes, templates],
  );
  const selected = chosen ?? savedTemplate ?? (customCover ? CUSTOM_COVER : null);

  const oversize = selected === CUSTOM_COVER && customCover?.size !== undefined && customCover.size > MAX_COVER_BYTES;
  const linkErrors = LINK_TYPES.filter((type) => !isValidLink(type, draft.links[type]));
  const dirty = JSON.stringify(draft) !== JSON.stringify(base);
  const canSave = dirty && !oversize && !reading && linkErrors.length === 0 && !write.busy;

  useEffect(() => {
    if (!dirty) return;
    const handler = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, [dirty]);

  function onUpload(file: File) {
    // The latest picture given wins over one still being read, even when it cannot be used.
    const read = ++reads.current;
    if (!ALLOWED_IMAGE_TYPES.includes(file.type)) {
      setReading(false);
      setUploadError("type");
      return;
    }
    setReading(true);
    setUploadError(null);
    const name = `cover/${file.name}`;
    const reader = new FileReader();
    reader.onload = () => {
      if (read !== reads.current) return;
      const url = reader.result as string;
      setReading(false);
      setCustomCover({ url, name, hash: "", size: file.size });
      setChosen(CUSTOM_COVER);
      setDraft((d) => ({ ...d, cover: url, coverName: name, coverHash: "" }));
    };
    reader.onerror = () => {
      if (read !== reads.current) return;
      setReading(false);
      setUploadError("read");
    };
    reader.readAsDataURL(file);
  }

  const covers: ShopStoreCover[] = [
    ...templates.map((tpl, i) => ({ key: tpl.name, url: tpl.url, label: `Template cover ${i + 1}`, selected: selected === tpl.name })),
    ...(customCover ? [{ key: CUSTOM_COVER, url: customCover.url, label: "Your cover", selected: selected === CUSTOM_COVER, custom: true }] : []),
  ];

  function pickCover(key: string) {
    // A choice made while an upload is still being read wins over it.
    reads.current++;
    setReading(false);
    setUploadError(null);
    // The cover already chosen stays as it is, so clicking it again leaves a clean form clean.
    if (key === selected) return;
    if (key === CUSTOM_COVER) {
      if (!customCover) return;
      setChosen(CUSTOM_COVER);
      setDraft((d) => ({ ...d, cover: customCover.url, coverName: customCover.name, coverHash: customCover.hash }));
      return;
    }
    const tpl = templates.find((t) => t.name === key);
    if (!tpl) return;
    setChosen(tpl.name);
    setDraft((d) => ({ ...d, cover: tpl.url, coverName: `cover/${tpl.name}`, coverHash: "" }));
  }

  const links: ShopStoreLinkField[] = LINK_TYPES.map((type) =>
    type === "website"
      ? { type, label: LABEL.website, value: draft.links.website, placeholder: LINK_PREFIX.website, error: isValidLink("website", draft.links.website) ? undefined : `Link should start with ${LINK_PREFIX.website}` }
      : { type, label: LABEL[type], value: draft.links[type].replace(LINK_PREFIX[type], ""), prefix: LINK_PREFIX[type] },
  );

  const setLink = (type: LinkType, value: string) =>
    setDraft((d) => ({
      ...d,
      links: { ...d.links, [type]: type === "website" ? value.replace(/\s/g, "") : value ? (LINK_PREFIX[type] + value).replace(/\s/g, "") : "" },
    }));

  return (
    <ShopStoreSettingsForm
      covers={covers}
      onPickCover={pickCover}
      onUpload={onUpload}
      coverError={
        // The latest picture's problem first: it is what the creator just did.
        uploadError === "type"
          ? "Use a PNG, JPEG or WebP picture."
          : uploadError === "read"
            ? "We couldn't read that picture. Try another one."
            : oversize
              ? `Maximum cover size is ${mb(MAX_COVER_BYTES)}; the image you chose is ${mb(customCover!.size!)}.`
              : undefined
      }
      description={draft.description}
      onDescription={(description) => setDraft((d) => ({ ...d, description }))}
      links={links}
      onLink={setLink}
      busy={write.busy}
      canSave={canSave}
      onSave={() => {
        if (!canSave || !host?.identity) return;
        void write.run("Saving your store…", "Store saved.", async () => {
          await saveStore(address, draft, host.identity!);
          setBase(draft);
          saved.current = true;
          invalidateShopQueries(keyOf(["store", address.toLowerCase()]));
          navigate(shopPath("creator", { address }));
          return null;
        });
      }}
      status={<WriteStatus state={write.state} />}
    />
  );
}

export function StoreSettingsView({ address }: { address: string }) {
  const store = useStore(address);
  const location = useLocation();
  const cameFrom = (location.state as { from?: unknown } | null)?.from;
  const backTo = typeof cameFrom === "string" && cameFrom.startsWith("/") && !cameFrom.startsWith("//") ? cameFrom : shopPath("creator", { address });
  const onBack = useLinkClickHandler<HTMLAnchorElement>(backTo);
  return (
    <ShopStoreSettingsPage backHref={backTo} onBack={onBack} guestHref={shopPath("creator", { address })}>
      {store.isPending ? (
        <Loading label="Loading your store…" />
      ) : store.data === undefined ? (
        // Only without a store: a later read that fails leaves the open form, and what was typed in it, as they are.
        <LoadFailure error={store.error} what="Your store" onRetry={() => void store.refetch()} />
      ) : (
        <StoreSettingsForm key={JSON.stringify(store.data)} address={address} initial={draftFromStore(store.data)} />
      )}
    </ShopStoreSettingsPage>
  );
}

export default function StoreSettings() {
  const { account } = useShopWallet();
  if (!account) return <ShopSignInPanel page="Store settings" title="Sign in to set up your store" body="Add a cover, a description and your links, so shoppers know whose store they are in." />;
  return (
    <EnsureQueryClient>
      <div className="seller-page">
        <StoreSettingsView address={account} />
      </div>
    </EnsureQueryClient>
  );
}
