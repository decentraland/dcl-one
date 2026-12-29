import { data, redirect, useFetcher, type ShouldRevalidateFunction } from "react-router";
import { type SitesLocaleHandle } from "@dcl/one-ui";
import { browserCatalystBase } from "@/data/lib/catalyst/bases";
import { allowVerification } from "@/data/lib/help/discord-limit.server";
import { discordConfig, createInvite } from "@/data/lib/help/discord.server";
import SitesLayout from "@/features/components/chrome/SitesLayout";
import { DiscordInvite } from "@/features/help/DiscordInvite";
import { readCapped } from "../lib/auth-transfer";
import { discoveryDocument } from "../lib/discovery.server";
import { publicBase } from "../lib/social-meta";
import { staticPageMeta } from "../lib/static-page-meta";
import type { Route } from "./+types/discord";

export const handle = { sitesLocalized: true } satisfies SitesLocaleHandle;

export function meta({ matches }: Route.MetaArgs) {
  return staticPageMeta("/discord", publicBase(matches));
}

export function loader({ request }: Route.LoaderArgs) {
  const config = discordConfig();
  if (config) {
    const canonical = browserCatalystBase();
    if (canonical && new URL(request.url).host !== new URL(canonical).host) {
      return redirect(new URL("/discord", canonical).href, { headers: { "Cache-Control": "no-store" } });
    }
    return { sitekey: config.sitekey };
  }
  // The short link ends at decentraland.org/discord. Never redirect that host to itself.
  if (new URL(browserCatalystBase() || request.url).hostname === "decentraland.org") {
    return { sitekey: null };
  }
  return redirect("https://dcl.gg/discord", { headers: { "Cache-Control": "no-store" } });
}

export async function action({ request }: Route.ActionArgs) {
  const answer = (status: number, invite: string | null = null) =>
    data({ invite, limited: status === 429 }, { status, headers: { "Cache-Control": "private, no-store" } });
  if (request.method !== "POST") return answer(405);
  const config = discordConfig();
  if (!config) return answer(503);
  const origin = new URL(discoveryDocument(request).base).origin;
  if (request.headers.get("origin") !== origin) return answer(403);
  if (request.headers.get("content-type")?.split(";")[0] !== "application/x-www-form-urlencoded") return answer(415);
  let token;
  try {
    const body = await readCapped(new Response(request.body, { headers: request.headers }), 16_384);
    token = new URLSearchParams(body).get("captcha-response")?.trim();
  } catch {
    return answer(400);
  }
  if (!token) return answer(400);
  try {
    if (!await allowVerification(request)) return answer(429);
    const invite = await createInvite(config, token, request.signal);
    if (invite === "limited") return answer(429);
    return invite ? answer(200, invite) : answer(422);
  } catch {
    return answer(502);
  }
}

// The site key is unchanged by a submission. A failed POST must not trigger a second network request.
export const shouldRevalidate: ShouldRevalidateFunction = ({ formMethod, defaultShouldRevalidate }) =>
  formMethod === "POST" ? false : defaultShouldRevalidate;

export async function clientAction({ serverAction, request }: Route.ClientActionArgs) {
  try {
    return await serverAction();
  } catch {
    request.signal.throwIfAborted();
    return data({ invite: null, limited: false }, { status: 503 });
  }
}

export default function Discord({ loaderData }: Route.ComponentProps) {
  const fetcher = useFetcher<typeof clientAction>();
  return (
    <SitesLayout active="play">
      <DiscordInvite
        sitekey={loaderData.sitekey}
        pending={fetcher.state !== "idle"}
        invite={fetcher.data?.invite}
        limited={fetcher.data?.limited}
        submit={(token) => void fetcher.submit({ "captcha-response": token }, { method: "post" })}
      />
    </SitesLayout>
  );
}
