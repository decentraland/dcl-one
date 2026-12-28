import { dappsFlags } from "../feature-flags.server";

/**
 * Shows the legacy Marketplace Credits Program settings (`/account/credits` and its menu entry). Off, or
 * not answered by the flags service, the page is not found and the menu does not list it.
 */
export const ACCOUNT_CREDITS_SETTINGS = "dapps-account-credits-settings";

export async function creditsSettingsEnabled(): Promise<boolean> {
  return (await dappsFlags())[ACCOUNT_CREDITS_SETTINGS] === true;
}
