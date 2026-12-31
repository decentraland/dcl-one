import type { Frame } from "playwright-core";
import { lobby } from "./cases-world.mts";
import { Waiting } from "./evidence.mts";
import { SEPOLIA } from "./places.mts";
import { PAGE_MS, type Scenario } from "./scenarios.mts";
import { afterSignIn } from "./world-choice.mts";

const wait = { timeout: PAGE_MS };
export const WORLD_NAME: Scenario = {
  id: "IW-16", uc: "IW-16", title: "Claim a NAME with Ethereum MANA in the world",
  inWorld: true, unfilmed: true, on: SEPOLIA, roles: { a: "checks the NAME offer" },
  steps({ a, sites, gas }) {
    let hud!: Frame, quiet!: () => void;
    const name = ("e2e" + Date.now().toString(36)).slice(0, 15);
    const section = () => hud.locator('section[aria-label="Names"]');
    const claim = () => section().getByRole("button", { name: /^Claim name\b/i });
    return [{
      name: "A opens Names in the lobby with a wallet that declines every payment", part: "given", actor: "A",
      async run(s) {
        if (gas || !a.wallet.holds || a.wallet.chainId() !== SEPOLIA.chain.id) throw new Error("IW-16 requires a held Sepolia wallet");
        quiet = afterSignIn(a.wallet.wanted);
        hud = await lobby(a, sites, s);
        await hud.getByRole("button", { name: /^Shop$/i }).click(wait);
        await hud.getByRole("dialog", { name: /^Shop$/i }).getByRole("tab", { name: "Names", exact: true }).click(wait);
        await section().getByText("Unique name", { exact: true }).waitFor(wait);
        quiet();
      },
    }, {
      name: "A types a new NAME and sees what Claim name offers without pressing it", part: "when", actor: "A",
      async run(s) {
        await section().getByLabel("Your NAME", { exact: true }).fill(name);
        await claim().and(hud.locator(":enabled")).or(section().getByRole("status").filter({ hasText: /check that NAME|not available|taken/i })).first().waitFor(wait);
        s.note("Claim button: " + await claim().getAttribute("aria-label"));
        await s.shot("The NAME and how the Shop offers to pay for it");
        quiet();
        throw new Waiting("In the world, paying for a NAME with MANA only works on the main networks");
      },
    }];
  },
};
