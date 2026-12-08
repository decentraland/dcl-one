
import { useEffect, useState } from "react";
import { PreviewSurface, WebItemPreview } from "@dcl/one-ui/apps/shop/preview";

import { useWearerProfile, type WearerProfile } from "../lib/useWearerProfile";
import type { AvatarStatus } from "../../../wearable-preview/avatar";
import WearablePreview from "../../../wearable-preview/WearablePreview";
import type { OutfitData } from "../../../wearable-preview/outfit";
import type { CatalogItem } from "@shop/discovery/lib/catalogItem";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { avatarShape as profileShape, BASE_MALE, itemShapes, type BodyShapeUrn } from "@shop/detail/lib/bodyShape";
import { pickRenderer } from "../lib/pickRenderer";
import { decidePreviewDevice } from "../lib/previewDevice";
import { itemUrn } from "@shop/detail/lib/urn";
import { keepEquipped } from "@shop/detail/lib/wearableRules";
import { fetchWearableRules, sharedEntityBase } from "../lib/wearable-rules";
import { fetchEmoteClipUrl } from "../lib/emoteBase64";
import { useShopQuery } from "@dcl/one-ui";
import { REMOTE_FLAG, useRemoteFlagState } from "@dcl/one-ui/apps/shop/remote-flags";
import { NameArt } from "../../names/NameArt";

// The Explorer draws the preview itself and announces it before it is ready (bevy-host.ts).
const insideExplorer = () => typeof window !== "undefined" && (!!window.dclAvatarPreview || !!window.dclAvatarPreviewExpected);

const wornItemUrn = (urn: string) => {
  const p = urn.split(":");
  return p.length === 7 && /^collections-v[12]$/.test(p[3] ?? "") ? p.slice(0, 6).join(":") : urn;
};

async function fetchWornOutfit(profile: WearerProfile, tryOn: { urn: string; category: string } | null, base: string | undefined): Promise<OutfitData | null> {
  const avatar = profile?.avatar;
  if (!avatar?.bodyShape) return null;
  const worn = [...new Set((avatar.wearables ?? []).map(wornItemUrn))];
  const rules = await fetchWearableRules(worn, [avatar.bodyShape, ...(tryOn ? [tryOn.urn] : [])], base);
  const kept = new Set(keepEquipped(rules, tryOn ? [tryOn.category] : []).map((u) => u.toLowerCase()));
  const known = new Set(rules.map((r) => r.urn.toLowerCase()));
  const wearables = worn.filter((u) => kept.has(u.toLowerCase()) || !known.has(u.toLowerCase()));
  return {
    bodyShape: avatar.bodyShape,
    wearables: tryOn ? [...wearables, tryOn.urn] : wearables,
    skin: avatar.skin ?? undefined,
    hair: avatar.hair ?? undefined,
    eyes: avatar.eyes ?? undefined,
  };
}

function defaultProfileFor(key: string): string {
  let h = 0;
  for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) >>> 0;
  return `default${(h % 159) + 1}`;
}

type ItemPreviewProps = { item: CatalogItem; avatarShape?: BodyShapeUrn | null; renderer?: "full" | "lite" };

function ExplorerItemPreview({ item, avatarShape = null, renderer }: ItemPreviewProps) {
  const [show3d, setShow3d] = useState(renderer === "full");
  useEffect(() => {
    if (!renderer && pickRenderer().reason !== "no-webgl") setShow3d(true);
  }, [renderer]);
  const [status, setStatus] = useState<AvatarStatus>("loading");
  const [view, setView] = useState<"avatar" | "item">("avatar");
  const [replay, setReplay] = useState(0);
  const urn = item.urn ?? itemUrn(item);
  const canPreview = !!urn && item.category !== "ens";
  const isEmote = item.category === "emote";
  const { account } = useShopWallet();
  const tryOn = isEmote ? null : { urn: urn!, category: item.wearableCategory ?? "" };
  const wearer = account ?? defaultProfileFor(urn ?? item.id);
  const profile = useWearerProfile(wearer, canPreview && show3d);
  const base = urn && profile.data !== undefined ? sharedEntityBase([urn, profile.data?.avatar?.bodyShape ?? "", ...(profile.data?.avatar?.wearables ?? [])].filter(Boolean)) : undefined;
  const worn = useShopQuery(profile.data !== undefined ? ["worn-outfit", wearer, urn, tryOn?.category ?? null] : null, () => fetchWornOutfit(profile.data!, tryOn, base), { staleMs: 5 * 60_000 });
  const waiting = canPreview && show3d && (profile.isLoading || worn.isLoading);
  const wornShape = profileShape(worn.data ? { avatar: worn.data } : null);
  const shopperShape = avatarShape ?? (account ? wornShape : null);
  const shapes = itemShapes(item);
  const body = shopperShape && shapes.includes(shopperShape) ? shopperShape : (shapes[0] ?? BASE_MALE);
  const mismatch = !!shopperShape && !shapes.includes(shopperShape);
  const outfit = worn.data && !mismatch && (!wornShape || shapes.includes(wornShape)) ? worn.data : undefined;
  const failed = status === "error" || status === "empty";
  const preview3d = show3d && canPreview && !failed && (isEmote || view === "avatar");
  const scene = preview3d && !profile.isLoading;
  useEffect(() => {
    if (!scene && !failed) setStatus("loading");
  }, [scene, failed]);
  const shownStatus: AvatarStatus = !scene && !failed ? "loading" : status;
  const clip = useShopQuery(isEmote && urn && show3d && !waiting ? ["emote-clip", urn, body] : null, (signal) => fetchEmoteClipUrl(urn!, body, signal), { staleMs: 30 * 60_000 });

  return (
    <PreviewSurface
      name={item.name}
      status={show3d ? shownStatus : "thumbnail"}
      thumbnail={!preview3d || shownStatus !== "ready" ? item.thumbnail : undefined}
      overlay={preview3d}
      loading={preview3d && shownStatus === "loading" && !item.thumbnail}
      unavailable={show3d && failed}
      view={show3d && canPreview && !failed && !isEmote ? { current: view, select: setView } : undefined}
      emote={show3d && canPreview && !failed && isEmote && status === "ready" ? { replay, play: () => setReplay((n) => n + 1) } : undefined}
      show={!show3d && canPreview ? () => setShow3d(true) : undefined}
      shapeNote={mismatch ? body : undefined}
    >
      {scene ? (
        <WearablePreview
          base={base}
          urns={isEmote ? [] : [urn!]}
          body={body}
          outfit={outfit}
          outfitPending={waiting}
          emote={isEmote ? (clip.data ?? "idle") : undefined}
          emoteNonce={replay}
          spin={!isEmote}
          zoom={1.05}
          onStatus={setStatus}
        />
      ) : null}
    </PreviewSurface>
  );
}

function WebPreviewHost({ item, avatarShape = null, renderer }: ItemPreviewProps) {
  const urn = item.urn ?? itemUrn(item);
  const canPreview = !!urn && item.category !== "ens";
  const [show3d, setShow3d] = useState(renderer === "full");
  const [fullDevice, setFullDevice] = useState<boolean | null>(renderer ? renderer === "full" : null);
  useEffect(() => {
    if (renderer || !canPreview) return;
    return decidePreviewDevice((decision) => {
      setFullDevice(decision.renderer === "full");
      if (decision.reason !== "no-webgl") setShow3d(true);
    });
  }, [renderer, canPreview]);
  const { account } = useShopWallet();
  const wanted = canPreview && show3d;
  const profile = useWearerProfile(account, wanted);
  const unityFlag = useRemoteFlagState(REMOTE_FLAG.unityWearablePreview, wanted);
  const bevyFlag = useRemoteFlagState(REMOTE_FLAG.bevyAvatarPreview, wanted);
  const ownBody = account ? profile.data?.avatar?.bodyShape : null;
  return (
    <WebItemPreview
      item={item}
      urn={urn}
      avatarShape={avatarShape}
      fullDevice={fullDevice}
      show3d={show3d}
      onShow={() => setShow3d(true)}
      account={account}
      ownBody={ownBody}
      profileLoading={profile.isLoading}
      unityFlag={unityFlag}
      bevyFlag={bevyFlag}
    />
  );
}
function NamePreview({ item }: ItemPreviewProps) {
  return (
    <PreviewSurface name={item.name} status="name" overlay={false} loading={false} unavailable={false}>
      <NameArt name={item.name} large label={`${item.name}.dcl.eth`} />
    </PreviewSurface>
  );
}

export default function ItemPreview(props: ItemPreviewProps) {
  if (props.item.category === "ens") return <NamePreview {...props} />;
  return insideExplorer() ? <ExplorerItemPreview {...props} /> : <WebPreviewHost {...props} />;
}
