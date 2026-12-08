// /discord: serves the reference's public invite link, since decentraland.org's hCaptcha-gated generator needs a
// Foundation lambda this node does not have.
import { redirect } from "react-router";

const DISCORD_URL = "https://dcl.gg/discord";

export function loader() {
  return redirect(DISCORD_URL);
}
