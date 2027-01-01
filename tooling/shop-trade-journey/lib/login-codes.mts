// The login service mails an address at most 3 codes in 5 minutes, and takes its "+tag" variants for the same address. Every
// run on this computer counts the codes it asks for here, rehearsals and repeats included, and waits for its turn.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { claims } from "./email-budget.mts";

const CODES = 3;
/** Five minutes, and some seconds for the clocks to differ. */
const WINDOW_MS = 5 * 60_000 + 10_000;
const clock = { now: Date.now, pause: (ms: number) => new Promise<void>((done) => setTimeout(done, ms)), say: (text: string) => console.log(text) };

/** The address without its tag, as the service counts it. */
const counted = (address: string) => address.trim().toLowerCase().replace(/\+[^@]*(?=@)/, "");

/** Waits until a code can be asked for, and counts it. `refused`: the service said no, so somebody else asked for some too, and
 * the next one waits until the oldest that is known is out of the count. */
export async function codeTurn(address: string, { dir = claims(), time = clock } = {}): Promise<{ refused(): void }> {
  const file = join(dir, "login-codes-" + createHash("sha256").update(counted(address)).digest("hex") + ".json");
  const read = (): { asked: number[]; until: number } => {
    try { return JSON.parse(readFileSync(file, "utf8")); }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return { asked: [], until: 0 };
      throw new Error("the count of sign-in codes can't be read");
    }
  };
  const write = (next: { asked: number[]; until: number }) => {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(`${file}.${process.pid}`, JSON.stringify(next), { mode: 0o600 });
    renameSync(`${file}.${process.pid}`, file);
  };
  for (;;) {
    const now = time.now(), { asked, until } = read();
    const recent = asked.filter((at) => at > now - WINDOW_MS && at <= now).sort((one, other) => one - other);
    const free = Math.max(until, recent.length < CODES ? 0 : recent.at(-CODES)! + WINDOW_MS);
    if (free <= now) {
      write({ asked: [...recent, now], until: 0 });
      return { refused: () => { const was = read(); write({ ...was, until: Math.min(time.now(), ...was.asked) + WINDOW_MS }); } };
    }
    time.say(`Waiting ${Math.ceil((free - now) / 1000)} s to ask for a sign-in code: the login service limits them`);
    await time.pause(free - now);
  }
}
