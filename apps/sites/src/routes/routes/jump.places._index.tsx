import { JumpCard, JumpPage } from "@dcl/one-ui";
import { redirect } from "react-router";
import SitesLayout from "@/features/components/chrome/SitesLayout";

import { genericPlaceCard, readJumpTarget, toPlaceCard } from "@/data/lib/catalyst/jump/jump";
import { loadCreator, loadJumpPlace, loadParcelCreator, loadWorldEntity } from "@/data/lib/catalyst/jump/jump.server";
import { detectPlatform } from "@/features/download/options";
import { jumpInFor, mobileLaunch } from "@/features/jump/mobileLaunch";
import { cardProps } from "@/features/jump/view";

import { EVENTS_SECTION, destinationMeta, jumpCanonicalPath, jumpPosition, parcelCard, sectionCard, worldCard } from "../lib/destination-meta";
import { absoluteUrl, publicBase } from "../lib/social-meta";
import type { Route } from "./+types/jump.places._index";

export function meta({ loaderData, location, matches }: Route.MetaArgs) {
  const params = new URLSearchParams(location.search);
  const world = readJumpTarget(params).realm;
  const position = jumpPosition(params);
  const row = loaderData?.place ?? null;
  const card = world ? worldCard(world, row) : position ? parcelCard(position, row) : sectionCard(EVENTS_SECTION);
  return destinationMeta(card, { url: absoluteUrl(publicBase(matches), jumpCanonicalPath(location.pathname, params, "place")) });
}

const INVALID = "/jump/places/invalid";

export async function loader({ request }: Route.LoaderArgs) {
  const target = readJumpTarget(new URL(request.url).searchParams);
  if (!target.validPosition || !target.validRealm) throw redirect(INVALID);
  const opts = { signal: request.signal };
  const world = target.realm ?? null;
  const [entity, place, parcelCreator] = await Promise.all([
    world ? loadWorldEntity(world, opts).catch(() => undefined) : undefined,
    loadJumpPlace(target, opts).then(
      (record) => ({ record }),
      (error: unknown) => {
        if (request.signal.aborted) throw error;
        throw new Response("Places are temporarily unavailable", { status: 503 });
      },
    ),
    world ? null : loadParcelCreator(target.coordinates, opts).catch(() => null),
  ]);
  if (entity === null) throw redirect(INVALID);
  const owner = entity?.metadata?.owner;
  const creator = owner ? await loadCreator(owner, opts).catch(() => null) : parcelCreator;
  const card = place.record ? toPlaceCard(place.record) : genericPlaceCard(target.coordinates, target.realm);
  return {
    place: place.record,
    card: cardProps(card, creator),
    launch: mobileLaunch(detectPlatform(request.headers.get("user-agent")), card),
  };
}

export function headers() {
  return { Vary: "User-Agent" };
}

export default function JumpPlaces({ loaderData }: Route.ComponentProps) {
  const { card, launch } = loaderData;
  return (
    <SitesLayout active="play" overlayNav>
      <JumpPage>
        <JumpCard {...card} {...jumpInFor(card.jumpInHref, launch)} />
      </JumpPage>
    </SitesLayout>
  );
}
