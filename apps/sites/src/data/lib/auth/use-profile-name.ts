import { queryOptions, useQuery, type QueryClient } from "@tanstack/react-query";
import { getAvatarBackgroundColor, getDisplayName } from "@web-core/profile/avatarColor";

import { profileFaceUrl, profileSnapshotUrl } from "./profile-face-url";
import { isProfileOfAddress, profileDisplayName } from "./profile-label";

type ProfileIdentity = {
  name: string;
  avatarUrl: string;
  bodyUrl: string;
  /** The avatar disc's colour decentraland.org derives from the display name; empty until the profile loads. */
  avatarColor: string;
};

const EMPTY: ProfileIdentity = { name: "", avatarUrl: "", bodyUrl: "", avatarColor: "" };

/** An account's profile as its name and pictures are drawn from: read once for each account, by a module loaded only then. */
const identityQuery = (address: string) =>
  queryOptions({
    queryKey: ["profile", "identity", address.toLowerCase()] as const,
    queryFn: async ({ signal }) => (await import("../catalyst/social/profile")).fetchProfile(address, { signal }),
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });

export function useProfileIdentity(
  address: string | null | undefined,
  isConnected: boolean,
): ProfileIdentity {
  const { data: avatar } = useQuery({ ...identityQuery(address ?? ""), enabled: isConnected && !!address });
  if (!isConnected || !address || !avatar || !isProfileOfAddress(avatar, address)) return EMPTY;
  return {
    name: profileDisplayName(avatar),
    avatarUrl: profileFaceUrl(avatar.avatar?.snapshots?.face256),
    bodyUrl: profileSnapshotUrl(avatar.avatar?.snapshots?.body, "body.png"),
    avatarColor: getAvatarBackgroundColor(getDisplayName(avatar.name, avatar.hasClaimedName, avatar.ethAddress ?? address)),
  };
}

/** `address`'s profile now carries `name`, a NAME of its own: wherever its identity is drawn says so at once. */
export async function renameProfileIdentity(queries: QueryClient, address: string, name: string): Promise<void> {
  const { queryKey } = identityQuery(address);
  // A read from before the change would put the old name back.
  await queries.cancelQueries({ queryKey });
  if (queries.getQueryData(queryKey)) queries.setQueryData(queryKey, (avatar) => avatar && { ...avatar, name, hasClaimedName: true });
  else await queries.invalidateQueries({ queryKey });
}
