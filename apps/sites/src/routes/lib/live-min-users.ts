/** Only an explicit zero overrides the Home threshold or the Places rollout flag. */
export function includeQuietScenes(params: URLSearchParams): boolean {
  return params.get("minUsers") === "0";
}
