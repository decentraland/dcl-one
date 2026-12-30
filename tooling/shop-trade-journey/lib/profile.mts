import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { PAGE_MS, type Context, type Step } from "./scenarios.mts";

type Player = { name?: string; version?: number; avatar: { snapshots?: unknown; wearables: string[] } };
type Metadata = { avatars: Player[] };
type Profile = { id: string; type: string; pointers: string[]; metadata: Metadata };

/** Only an empty, successful answer means there is no profile to keep. */
export async function activeProfile(origin: string, address: string): Promise<Profile | null> {
  const pointer = address.toLowerCase();
  const response = await fetch(`${origin}/content/entities/active`, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(8000),
    headers: { "content-type": "application/json" }, body: JSON.stringify({ pointers: [pointer] }),
  });
  if (!response.ok) throw new Error(`the site couldn't read the profile (HTTP ${response.status})`);
  const rows = await response.json() as Profile[];
  if (Array.isArray(rows) && !rows.length) return null;
  const row = rows?.[0];
  const players = row?.metadata?.avatars;
  const player = players?.[0];
  if (!Array.isArray(rows) || rows.length !== 1 || row?.type !== "profile" || typeof row.id !== "string" || !row.id ||
      !isDeepStrictEqual(row.pointers, [pointer]) || !Array.isArray(players) || players.length !== 1 ||
      !Array.isArray(player?.avatar?.wearables) || !Number.isSafeInteger(player.version ?? 0)) throw new Error("unexpected profile for A");
  return row;
}

export function assignedProfile(before: Profile, current: Profile, name: string) {
  const expected = structuredClone(before.metadata);
  const player = expected.avatars[0]!;
  Object.assign(player, { name, hasClaimedName: true, version: (player.version ?? 0) + 1 });
  delete player.avatar.snapshots;
  return current.id !== before.id && isDeepStrictEqual(current.metadata, expected);
}

export async function restoreIfAssigned(before: Profile, current: Profile, name: string, publish: (id: string, metadata: Metadata) => Promise<void>) {
  if (current.id === before.id) return;
  const player = current.metadata.avatars[0]!;
  if (player.name !== name) throw new Error("A's profile changed elsewhere, so it was left alone");
  const metadata = structuredClone(before.metadata);
  metadata.avatars[0]!.version = (player.version ?? 0) + 1;
  await publish(current.id, metadata);
}

export const returnedFromSetup = (url: URL, origin: string) =>
  url.origin === origin && (url.pathname === "/shop" || url.pathname === "/shop/overview");

export function avatarName(c: Context, bought: () => string): { save: Step; assign: Step; restore: Step } {
  const { page, address } = c.a;
  const read = () => activeProfile(c.sites, address);
  let before: Profile | null = null;
  let pressedAt = 0;
  let confirmed = false;
  return {
    save: {
      name: "A saves its profile, creating one first if needed", actor: "A", part: "given",
      async run(s) {
        if (!c.profile || !c.gas) throw new Error("only A in a run that pays can restore its profile");
        before = await read();
        if (!before) {
          await page.goto(`${c.sites}/auth/quick-setup?redirectTo=%2Fshop`);
          await page.getByRole("heading", { name: "Create your profile" }).waitFor({ timeout: PAGE_MS });
          await page.getByLabel("Display name").fill("ShopAvatar");
          await page.getByRole("checkbox", { name: /I agree to the/ }).check();
          await page.getByRole("button", { name: "Create profile", exact: true }).click();
          await page.waitForURL((url) => returnedFromSetup(url, c.sites), { timeout: PAGE_MS });
          before = await s.wait("A's first profile", async () => (await read()) ?? undefined, PAGE_MS);
        }
        await writeFile(join(c.profile.dir, "profile-before.json"), JSON.stringify(before), { mode: 0o600, flag: "wx" });
      },
    },
    assign: {
      name: "A presses Assign to avatar and sees the new NAME in the header without reloading", actor: "A", part: "then",
      async run(s) {
        if (!before || (await read())?.id !== before.id) throw new Error("A's saved profile has changed");
        const gas = () => c.chain.getBalance({ address });
        const had = await gas();
        const opened = await page.evaluate(() => performance.timeOrigin);
        const name = bought();
        const problem = page.getByTestId("assign-name-failed").or(page.getByTestId("assign-name-unconfirmed"));
        const check = async () => {
          if (await problem.isVisible()) throw new Error((await problem.innerText()).replace(/\s+/g, " ").trim());
        };
        await page.getByRole("button", { name: "Assign to avatar", exact: true }).click();
        const confirm = page.getByTestId("assign-name-confirm");
        await confirm.or(problem).waitFor({ timeout: PAGE_MS });
        await check();
        if (!(await confirm.innerText()).includes(name)) throw new Error("the confirmation doesn't name the purchase");
        await s.shot("the NAME to assign");
        pressedAt = Date.now();
        await page.getByRole("button", { name: "Assign", exact: true }).click();
        const done = page.getByTestId("assign-name-done");
        await done.or(problem).waitFor({ timeout: PAGE_MS });
        await check();
        confirmed = true;
        await s.shot("the avatar's new NAME");
        await page.getByRole("button", { name: "Done", exact: true }).click();
        const header = page.getByRole("button", { name: new RegExp(`^Account: ${name}(?:,|$)`) }).first();
        const current = await s.wait("the updated profile and the new NAME in the header", async () => {
          const row = await read();
          if (row && row.id !== before!.id && await header.isVisible()) return row;
        }, PAGE_MS);
        if (!assignedProfile(before, current, name)) throw new Error("the profile differs from the saved one beyond the NAME, claim, version or snapshots, or one of those is wrong");
        if (opened !== await page.evaluate(() => performance.timeOrigin)) throw new Error("the page reloaded to show the NAME");
        if (had !== await gas()) throw new Error("A's ETH changed when it assigned the NAME");
      },
    },
    restore: {
      name: "A restores its saved profile", actor: "A", part: "after", always: true,
      async run(s) {
        if (!pressedAt || !before) return;
        const saved = before;
        let current = await read();
        while (!confirmed && current?.id === saved.id && Date.now() - pressedAt < PAGE_MS) {
          await sleep(1000);
          current = await read();
        }
        if (!current) throw new Error("A's profile disappeared before cleanup");
        await restoreIfAssigned(saved, current, bought(), async (id, metadata) => {
          await sleep(3100);
          if ((await read())?.id !== id) throw new Error("A's profile changed before cleanup");
          const restored = await c.profile!.publish(metadata);
          await s.wait("the saved profile to be back", async () => {
            const row = await read();
            if (row?.id !== restored) return;
            if (!isDeepStrictEqual(row.metadata, metadata)) throw new Error("A's saved profile is not back");
            return true;
          }, PAGE_MS);
        });
      },
    },
  };
}
