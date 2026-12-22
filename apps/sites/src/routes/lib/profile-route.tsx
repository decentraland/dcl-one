import { HydrationBoundary } from "@tanstack/react-query";
import { useParams, useRouteError, useRouteLoaderData } from "react-router";

import { ProfileError, sitesLanguage, useProfileCopy, type ProfileCopy, type SitesLocale } from "@dcl/one-ui";

import { parseCookies } from "@/core/lib/telemetry/session";
import { normalizeAddress } from "@/data/lib/catalyst/social/profile";
import { profileKeys } from "@/data/lib/profile/queries";
import { isProfileError, profileErrorAddress, profileErrorReason, type ProfileErrorReason } from "@/features/profile/errors";
import { ProfilePage } from "@/features/profile/ProfilePage";
import { profileHref } from "@/features/profile/tabs";
import { useFailedReadRecovery } from "@/features/components/useFailedReadRecovery";

import type { ProfileLoaderData } from "./profile-loader.server";
import { absoluteImage, absoluteUrl, notFoundMeta, publicBase, socialMeta } from "./social-meta";

/** Client navigations fetch through the browser client; only the first document carries server data. */
export async function profileClientLoader() {
  return null;
}

export function ProfileRoute({ loaderData }: { loaderData: ProfileLoaderData | null | undefined }) {
  const params = useParams();
  const root = useRouteLoaderData("root") as { sid?: string | null } | undefined;
  const sid = loaderData?.sid ?? root?.sid ?? "";
  return (
    <HydrationBoundary state={loaderData?.dehydratedState}>
      <ProfilePage
        address={params.address ?? ""}
        tabSegment={params.tab}
        ownOnServer={loaderData?.own}
        sid={sid}
      />
    </HydrationBoundary>
  );
}

export const PROFILE_DESCRIPTION = "Meet this Decentraland member: see their creations, communities, places and photos.";

const profileMetadata = {
  en: { title: "Decentraland Profile", description: PROFILE_DESCRIPTION },
  es: { title: "Perfil de Decentraland", description: "Conoce a este miembro de Decentraland y descubre sus creaciones, comunidades, lugares y fotos." },
  fr: { title: "Profil Decentraland", description: "Découvrez ce membre de Decentraland, ses créations, ses communautés, ses lieux et ses photos." },
  zh: { title: "Decentraland 个人资料", description: "了解这位 Decentraland 成员，探索其创作、社区、地点和照片。" },
  ko: { title: "Decentraland 프로필", description: "이 Decentraland 회원의 창작물, 커뮤니티, 장소, 사진을 살펴보세요." },
  ja: { title: "Decentraland プロフィール", description: "このDecentralandメンバーの作品、コミュニティ、スポット、写真をチェックしましょう。" },
} satisfies Record<SitesLocale, { title: string; description: string }>;

/** Every tab shares the profile's canonical URL and uses the member's own bio when available. */
export function profileMeta({
  loaderData,
  params,
  error,
  matches,
}: {
  loaderData?: ProfileLoaderData | null;
  params: { address?: string };
  error?: unknown;
  matches: Parameters<typeof publicBase>[0];
}) {
  if (isProfileError(error) && profileErrorReason(error) === "not-found") return notFoundMeta();
  const root = matches.find((match) => match?.id === "root")?.loaderData as { locale?: SitesLocale } | undefined;
  // The footer saves a new language without reloading the root loader.
  const selected = typeof document === "undefined" ? undefined : parseCookies(document.cookie).lang;
  const copy = profileMetadata[sitesLanguage(selected ?? root?.locale).code];
  const base = publicBase(matches);
  const card = loaderData?.card;
  const address = loaderData?.address ?? normalizeAddress(params.address);
  return socialMeta({
    title: card?.name ? `${card.name} - ${copy.title}` : copy.title,
    description: card?.description ?? copy.description,
    image: absoluteImage(base, card?.image),
    smallImage: true,
    type: "profile",
    url: address ? absoluteUrl(base, profileHref(address)) : undefined,
  });
}

/** The error screen's title and body for each failure, in the site's language. */
export function profileErrorCopy(
  reason: ProfileErrorReason,
  address: string,
  copy: ProfileCopy["screens"],
): { title: string; body: string } {
  return reason === "not-found"
    ? { title: copy.notFoundTitle, body: copy.notFoundBody(address) }
    : { title: copy.unavailableTitle, body: copy.unavailableBody };
}

/**
 * The document request's 404/503 response and a client navigation's failed profile read render the
 * same screen. Retry resets only failed reads without data; leaving additionally requires the read
 * to be inactive and idle. Newer data and requests remain owned by their current observers.
 */
export function ProfileErrorBoundary() {
  const error = useRouteError();
  const params = useParams();
  const text = useProfileCopy();
  const address = normalizeAddress(params.address);
  // A bug is the root boundary's to show, not a profile failure.
  if (!isProfileError(error)) throw error;
  const reason = profileErrorReason(error);
  const copy = profileErrorCopy(reason, profileErrorAddress(error) ?? params.address ?? "", text.screens);

  const retry = useFailedReadRecovery(profileKeys.profile(address));

  return <ProfileError {...copy} onRetry={reason === "unavailable" ? retry : undefined} />;
}
