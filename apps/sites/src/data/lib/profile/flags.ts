export const REFERRAL_FLAG = "dapps-show-referral";

export type ProfileFlags = { referral: boolean };

export function profileFlagsFrom(flags: Readonly<Record<string, unknown>> | null | undefined): ProfileFlags {
  return { referral: flags?.[REFERRAL_FLAG] === true };
}

/**
 * The flags as this site's server reads them (`/internal/dapps-flags`): the flags service answers by the asking site,
 * so a browser on another domain would see every flag off. Browser only.
 */
export async function fetchProfileFlags(opts: { signal?: AbortSignal } = {}): Promise<ProfileFlags> {
  const res = await fetch("/internal/dapps-flags?known=1", { signal: opts.signal, headers: { accept: "application/json" } });
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`the flags route answered ${res.status}`);
  }
  return profileFlagsFrom((await res.json()) as Record<string, unknown>);
}
