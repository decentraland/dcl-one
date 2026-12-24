import { allowInvite } from "./discord-limit.server";
import { withDeadline } from "../request-deadline";

export function discordConfig(env = process.env) {
  const sitekey = env.HCAPTCHA_SITEKEY?.trim();
  const secret = env.HCAPTCHA_SECRET?.trim();
  const token = env.DISCORD_BOT_TOKEN?.trim();
  const channel = env.DISCORD_INVITE_CHANNEL_ID?.trim();
  if (!sitekey || !secret || !token || !channel || !/^\d{17,20}$/.test(channel)) return null;
  return { sitekey, secret, token, channel };
}

type Config = NonNullable<ReturnType<typeof discordConfig>>;

/** One verification, one short-lived single-use invite. Never retry either POST. */
export async function createInvite(config: Config, response: string, signal: AbortSignal) {
  return withDeadline(async (deadline) => {
    const options = { method: "POST", signal: deadline, redirect: "error" } as const;
    const verified = await fetch("https://api.hcaptcha.com/siteverify", {
      ...options,
      body: new URLSearchParams({ secret: config.secret, sitekey: config.sitekey, response }),
    });
    if (!verified.ok || (await verified.json()).success !== true) return null;
    if (!await allowInvite()) return "limited";
    const invite = await fetch(`https://discord.com/api/v10/channels/${config.channel}/invites`, {
      ...options,
      headers: { Authorization: `Bot ${config.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ max_age: 600, max_uses: 1, unique: true }),
    });
    if (!invite.ok) return null;
    const { code } = await invite.json();
    return typeof code === "string" && /^[a-zA-Z0-9-]+$/.test(code) ? `https://discord.com/invite/${code}` : null;
  }, 12_000, signal);
}
