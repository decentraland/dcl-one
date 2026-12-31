// The page where Stripe takes a card for a pack of Credits. The site has Stripe in its test mode, where nothing is charged,
// and these runs stay out of any other page to pay on.
import type { ElementHandle, Frame, Locator, Request } from "playwright-core";
import { guarded } from "./browser.mts";
import { journeyEnv, taggedInbox } from "./env.mts";
import { Held, pictured, untraced, Waiting, type StepTools } from "./evidence.mts";
import { PAGE_MS, type Person } from "./scenarios.mts";

/** The cards that Stripe publishes for its test mode. They are nobody's, and pay for nothing outside it. */
const CARDS = { pays: "4242424242424242", declined: "4000000000000002" } as const;
const CHECKOUT = "https://checkout.stripe.com";
/** The path of a card page of Stripe's test mode, which names its orders apart from the ones that charge. */
const SESSION = /^\/(?:[a-z]\/)?pay\/(cs_test_[A-Za-z0-9]+)$/;
const sessionOf = (url: URL): string | undefined => (url.origin === CHECKOUT && !url.username && !url.password ? SESSION.exec(url.pathname)?.[1] : undefined);
export const chargesNobody = (url: URL): boolean => sessionOf(url) !== undefined;
/** A page to pay on, whosever domain it has. Stripe's own pages name one in what follows their path, which is no such page. */
const isCheckout = (url: URL): boolean => /^(checkout|buy|billing|invoice|donate|book)\.stripe\.com$/.test(url.hostname) || /cs_(test|live)_/.test(url.pathname) || /^\/([a-z]\/)?pay\//.test(url.pathname);

/** Why these cases can't start, or null. The site mails a receipt to whoever pays, so it has to be someone of the tests. */
const inbox = () => journeyEnv().E2E_INBOX_ADDRESS;
/** The address of the tests that the site may write to. */
export const tellsAt = (): string => taggedInbox(inbox(), "notify");
export const noReceipts = async (): Promise<string | null> => (inbox() ? null : "an address for the receipts: E2E_INBOX_ADDRESS");

/** What a window that orders packs was given to pay: one session of Stripe's, the only page to pay on that it may open.
 * `strayed`: it went for another one, or was given one, which ends its visit. */
type Visit = { sites: string; session?: string; strayed: boolean };
const visits = new WeakMap<Person["page"], Visit>();
type CardWindow = Pick<Person, "page">;
export function bindTestOrder(page: Person["page"], sites: string, url: string) {
  const session = sessionOf(new URL(url));
  if (!session || visits.has(page) || page.video()) throw new Error(STRAYED);
  visits.set(page, { sites, session, strayed: false });
}
const ORDERS = /\/(pack-orders(\/[^/]+\/resume)?|credits\/(checkout|orders\/[^/]+\/resume))$/;
const STRAYED = "the site's card page isn't the test one of its order, so this run stays out of it";

/** Whether a window that orders packs may go there. Only its own top page opens the card page of its order. */
function mayOpen(visit: Visit, url: URL, where: "top" | "frame" | "window"): boolean {
  if (where === "frame") return !isCheckout(url);
  if (url.origin === new URL(visit.sites).origin) return true;
  return where === "top" && sessionOf(url) !== undefined && sessionOf(url) === visit.session;
}
function whereOf(page: Person["page"], request: Request): "top" | "frame" | "window" {
  const frame = request.frame();
  if (frame.parentFrame()) return "frame";
  return frame === page.mainFrame() ? "top" : "window";
}

/** Where the Shop's 3D previews come from, which show an item and nothing of whoever pays. */
const PREVIEWS = /^https:\/\/wearable-preview\.decentraland\.(org|zone)$/;
/** Only the site's own page is pictured, with nothing in it but its own frames and its previews. */
const onlyTheSite = (page: Pick<Person["page"], "frames">, sites: string): boolean =>
  page.frames().every((frame, n) => {
    const origin = URL.parse(frame.url())?.origin ?? "";
    return origin === new URL(sites).origin || (n > 0 && (/^(about:.*)?$/.test(frame.url()) || PREVIEWS.test(origin)));
  });

/**
 * Lets the page of `x` order packs of Credits, which a run that sends nothing cuts off otherwise, and open the card page of its
 * order: it costs nothing and charges nobody. A request for any other page to pay on is cut, also in a frame or a new window.
 * One that a redirect leads to can start to load, since no route is asked about it: it ends the visit at once, as a cut one
 * does, so nothing is typed, pressed or pictured there. Stripe's page shows the address of the receipts, so no picture, video
 * or trace is kept of it.
 */
export async function ordersPacks(x: Person, sites: string): Promise<void> {
  const { page } = x;
  if (visits.has(page)) return;
  if (page.video()) throw new Error("a window that pays by card can't be filmed");
  const visit: Visit = { sites, strayed: false };
  visits.set(page, visit);
  untraced.add(page);
  pictured.set(page, () => !visit.strayed && onlyTheSite(page, sites));
  const strays = () => {
    if (visit.strayed) return;
    visit.strayed = true;
    // What is on its way in any of its windows ends with the page that it was for.
    for (const p of x.context.pages()) void p.goto("about:blank").catch(() => {});
  };
  await x.context.route((url) => url.origin === new URL(sites).origin && ORDERS.test(url.pathname), guarded(async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    const response = await route.fetch({ timeout: PAGE_MS, maxRedirects: 0 });
    if (response.ok()) {
      // The Shop only learns of a page that this window may open.
      const { url } = (await response.json()) as { url?: unknown };
      const to = typeof url === "string" ? URL.parse(url) : null;
      const session = to ? sessionOf(to) : undefined;
      if (!session || (visit.session ?? session) !== session) {
        strays();
        return route.abort();
      }
      visit.session = session;
    }
    return route.fulfill({ response });
  }));
  await x.context.route(() => true, guarded((route) => {
    const request = route.request();
    if (!request.isNavigationRequest() || mayOpen(visit, new URL(request.url()), whereOf(page, request))) return route.fallback();
    strays();
    return route.abort();
  }));
  // A redirect is followed without asking any route.
  x.context.on("request", (request) => {
    if (!request.isNavigationRequest() || !request.redirectedFrom()) return;
    try {
      if (mayOpen(visit, new URL(request.url()), whereOf(page, request))) return;
    } catch {
      // A window that has no frame yet is none that this one should open.
    }
    strays();
  });
}

/** Throws unless the window is still at the card page of its order. */
const isATest = (x: CardWindow): void => {
  const visit = visits.get(x.page);
  if (!visit || visit.strayed || !mayOpen(visit, new URL(x.page.url()), "top") || !chargesNobody(new URL(x.page.url()))) throw new Error(STRAYED);
};
const isForm = (frame: Pick<Frame, "url">): boolean => URL.parse(frame.url())?.origin === "https://js.stripe.com";
/** Stripe draws the whole form in a frame of its own site, beside others that only work for it. */
export async function formOf(page: Pick<Person["page"], "frames">): Promise<Frame | undefined> {
  for (const frame of page.frames()) {
    if (!isForm(frame)) continue;
    // A frame may go while it is asked.
    if (await frame.getByTestId("payment-form-submit-button").isVisible().catch(() => false)) return frame;
  }
  return undefined;
}
const field = (form: Frame, name: string): Locator => form.locator(`input[name="${name}"]`);
/** Does `act` to what `at` finds, in the document that was just checked: a page that changes takes the element with it. */
async function inPlace(x: CardWindow, at: Locator, act: (e: ElementHandle) => Promise<unknown>, form?: Frame): Promise<void> {
  const element = await at.elementHandle({ timeout: PAGE_MS });
  isATest(x);
  if (!element || (form && !isForm(form))) throw new Error(STRAYED);
  await act(element as ElementHandle);
  if (visits.get(x.page)!.strayed) throw new Error(STRAYED);
}
const PERSON = "a person at Stripe's page: it asks for one before it takes a card, and these runs don't get around that";
const LOOK_MS = 500;
/**
 * Does `work` at Stripe's page, and gives it up once that page asks for a person: it goes to an empty page, so that nothing
 * already on its way is pressed. What fails is told as `what` alone, since Playwright's own words can hold the page's link and
 * what was typed in it.
 */
async function atStripe<T>(x: CardWindow, what: string, work: () => Promise<T>): Promise<T> {
  let over = false;
  const asked = (async (): Promise<never> => {
    while (!over) {
      if (await asksForPerson(x).catch(() => false)) throw new Waiting(PERSON);
      await new Promise((resolve) => setTimeout(resolve, LOOK_MS));
    }
    return new Promise<never>(() => {});
  })();
  const done = work();
  done.catch(() => {});
  try {
    return await Promise.race([done, asked]);
  } catch (e) {
    if (e instanceof Waiting) await x.page.goto("about:blank").catch(() => {});
    if (e instanceof Waiting || visits.get(x.page)?.strayed) throw e instanceof Waiting ? e : new Error(STRAYED);
    throw e instanceof Told || e instanceof Held ? e : new Error(what);
  } finally {
    over = true;
  }
}
/** A failure in words of these runs. */
class Told extends Error {}

/** Waits for Stripe's page, with its form open for a card */
export async function atCardPage(x: CardWindow, s: StepTools): Promise<void> {
  const { page } = x;
  await s.wait("Stripe's page", async () => {
    const visit = visits.get(page);
    if (!visit || visit.strayed) throw new Error(STRAYED);
    return new URL(page.url()).origin === CHECKOUT ? true : undefined;
  }, PAGE_MS);
  isATest(x);
  await atStripe(x, "Stripe's page shows no form for a card", async () => {
    const form = await s.wait("Stripe's form", () => formOf(page), PAGE_MS);
    const number = field(form, "number");
    // With other ways to pay beside it, the card's fields show once its row is chosen.
    const byCard = form.getByRole("button", { name: /^card/i }).first();
    await number.or(byCard).filter({ visible: true }).first().waitFor({ timeout: PAGE_MS });
    if (!(await number.isVisible())) await inPlace(x, byCard, (e) => e.click({ timeout: PAGE_MS }), form);
    await number.waitFor({ timeout: PAGE_MS });
  });
}

/** Whether Stripe wants to see that a person is there. The frames of that check are always in the page, and hidden until then. */
async function asksForPerson(x: CardWindow): Promise<boolean> {
  for (const frame of x.page.frames().filter((f) => /captcha/i.test(f.url()))) {
    const box = await frame.frameElement().then((e) => e.boundingBox(), () => null);
    if (box && box.width > 200 && box.height > 200 && box.x >= 0 && box.y >= 0) return true;
  }
  return false;
}

/** Fills Stripe's form with a test card, presses Pay, and waits until Stripe takes it or says that it doesn't. */
export async function paysByCard(x: CardWindow, s: StepTools, card: keyof typeof CARDS, receiptTag: "buyer" | "amoy" | "amoy-card" = "buyer"): Promise<void> {
  const { page } = x;
  isATest(x);
  await atStripe(x, "Stripe's page didn't take the card's details", async () => {
    const form = await formOf(page);
    if (!form) throw new Told("Stripe's page has no form to pay with");
    const fills = async (name: string, value: string) => {
      if (await field(form, name).isVisible()) await inPlace(x, field(form, name), (e) => e.fill(value, { timeout: PAGE_MS }), form);
    };
    await fills("email", taggedInbox(inbox(), receiptTag));
    for (const [name, value] of [["number", CARDS[card]], ["expiry", "1240"], ["cvc", "123"], ["name", "E2E test"], ["postalCode", "10001"]] as const) await fills(name, value);
    // It would keep the card for later, and ask for a phone.
    const keeps = field(form, "linkOptIn");
    if (await keeps.isChecked().catch(() => false)) await inPlace(x, keeps, (e) => e.uncheck({ force: true, timeout: PAGE_MS }), form);
    if (receiptTag !== "buyer") {
      const number = field(form, "number");
      if (card !== "pays" || !await number.isVisible() || (await number.inputValue()).replace(/\s/g, "") !== CARDS.pays)
        throw new Told("Expected the published test card");
    }
    await inPlace(x, form.getByTestId("payment-form-submit-button"), (e) => e.click({ timeout: PAGE_MS }), form);
    await s.wait(card === "pays" ? "Stripe to take the card" : "Stripe to decline the card", async () => {
      const visit = visits.get(page)!;
      if (visit.strayed) throw new Error(STRAYED);
      if (new URL(page.url()).origin === new URL(visit.sites).origin) {
        if (card === "declined") throw new Told("Stripe took a card that it should decline");
        return true;
      }
      // Between two pages it is at neither.
      if (new URL(page.url()).origin !== CHECKOUT) return undefined;
      isATest(x);
      const declined = form.getByText(/card (was|has been) declined/i).first();
      // The frame goes when Stripe takes the card.
      if (!(await declined.isVisible().catch(() => false))) return undefined;
      if (card === "pays") throw new Told("Stripe declined the card that pays");
      return true;
    }, 2 * PAGE_MS);
  });
}

/** Leaves Stripe's page by its own way back. */
export const leavesCardPage = (x: Person): Promise<void> =>
  atStripe(x, "Stripe's page has no way back", () => inPlace(x, x.page.getByRole("link", { name: /back/i }).first(), (e) => e.click({ timeout: PAGE_MS })));
