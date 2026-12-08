import { parseStatusPageUrl, parseStatusServices, type Service } from "./status";

export const DEFAULT_INTERCOM_APP_ID = "z0h94kay";

export type HelpConfig = {
  readonly services: readonly Service[];
  readonly statusPageUrl: string;
  readonly intercomAppId: string;
};

/** The deployment's INTERCOM_APP_ID, the production workspace when unset; empty turns the chat widget off. */
export function intercomAppId(env: Record<string, string | undefined> = process.env): string {
  return env.INTERCOM_APP_ID === undefined ? DEFAULT_INTERCOM_APP_ID : env.INTERCOM_APP_ID.trim();
}

/**
 * What /help reaches outside this node, each with a production default: HELP_STATUS_SERVICES (JSON list of `{name, url}`),
 * HELP_STATUS_PAGE_URL and INTERCOM_APP_ID (empty turns the chat widget off).
 */
export function helpConfig(env: Record<string, string | undefined> = process.env): HelpConfig {
  return {
    services: parseStatusServices(env.HELP_STATUS_SERVICES),
    statusPageUrl: parseStatusPageUrl(env.HELP_STATUS_PAGE_URL),
    intercomAppId: intercomAppId(env),
  };
}
