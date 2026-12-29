// The page where Stripe takes a card for a pack of Credits. The site has Stripe in its test mode, where nothing is charged,
// and no window of these runs opens another card page.
import { guarded } from "./browser.mts";
import { journeyEnv, taggedInbox } from "./env.mts";
import { untraced, Waiting, type StepTools } from "./evidence.mts";
import { PAGE_MS, type Person } from "./scenarios.mts";
import { appears } from "./shop.mts";

/** The cards that Stripe publishes for its test mode. They are nobody's, and pay for nothing outside it. */
const CARDS = { pays: "4242424242424242", declined: "4000000000000002" } as const;
const STRIPE = "checkout.stripe.com";
/** Stripe names the orders of its test mode apart from the ones that charge. */
export const chargesNobody = (url: URL): boolean => url.protocol === "https:" && url.hostname === STRIPE && /\/cs_test_[A-Za-z0-9]+$/.test(url.pathname);

/** Why these cases can't start, or null. The site mails a receipt to whoever pays, so it has to be someone of the tests. */
const inbox = () => journeyEnv().E2E_INBOX_ADDRESS;
export const noReceipts = async (): Promise<string | null> => (inbox() ? null : "an address for the receipts: E2E_INBOX_ADDRESS");

/** The windows whose site opened a card page that could charge someone. */
const charging = new WeakSet<Person["page"]>();
/**
 * Lets the page of `x` order packs of Credits, which a run that sends nothing cuts off otherwise, and open the card pages of
 * those orders: they cost nothing and charge nobody.
 */
export async function ordersPacks(x: Person): Promise<void> {
  // Its trace would hold the address that it types.
  untraced.add(x.page);
  await x.page.route((url) => url.pathname.endsWith("/pack-orders"), guarded((route) => route.continue()));
  await x.page.route((url) => /(^|\.)stripe\.com$/.test(url.hostname), guarded((route) => {
    const request = route.request();
    if (!request.isNavigationRequest() || request.frame() !== x.page.mainFrame() || chargesNobody(new URL(request.url()))) return route.fallback();
    charging.add(x.page);
    return route.abort();
  }));
}

const CHARGES = "the site's card page isn't one of Stripe's test mode, so this run stays out of it";
/** For a page that it got to by another way, such as a redirect. */
const isATest = (x: Person): void => {
  if (!chargesNobody(new URL(x.page.url()))) throw new Error(CHARGES);
};
const number = (x: Person) => x.page.locator("#cardNumber");
/** Waits for Stripe's page, with its form. */
export async function atCardPage(x: Person, s: StepTools): Promise<void> {
  const { page } = x;
  await page.waitForURL((url) => url.hostname === STRIPE, { timeout: PAGE_MS }).catch((e) => {
    throw charging.has(page) ? new Error(CHARGES) : e;
  });
  isATest(x);
  // With other ways to pay beside it, the card's form is in the page and hidden until its row is chosen.
  const byCard = page.getByText("Card", { exact: true }).filter({ visible: true }).first();
  await appears(page, s, number(x).filter({ visible: true }).or(byCard).first());
  if (!(await number(x).isVisible())) {
    // Something see-through covers the row and takes the press, as it takes a person's.
    const row = (await byCard.boundingBox())!;
    await page.mouse.click(row.x + row.width / 2, row.y + row.height / 2);
  }
  await number(x).waitFor({ timeout: PAGE_MS });
  await s.shot("Stripe's page, in its test mode");
}

/** Whether Stripe wants to see that a person is there. The frames of that check are always in the page, and hidden until then. */
async function asksForPerson(x: Person): Promise<boolean> {
  for (const frame of x.page.frames().filter((f) => /captcha/i.test(f.url()))) {
    const box = await frame.frameElement().then((e) => e.boundingBox(), () => null);
    if (box && box.width > 200 && box.height > 200 && box.x >= 0 && box.y >= 0) return true;
  }
  return false;
}

/** Fills Stripe's form with a test card, presses Pay, and waits until Stripe takes it or says that it doesn't. */
export async function paysByCard(x: Person, s: StepTools, card: keyof typeof CARDS): Promise<void> {
  const { page } = x;
  isATest(x);
  const email = page.locator("#email");
  if (await email.isVisible()) {
    // Before it is typed: that page may not let the run's own style in.
    await email.evaluate((e) => Object.assign((e as unknown as { style: object }).style, { color: "transparent", background: "#8a8494" }));
    await email.fill(taggedInbox(inbox(), "buyer"));
  }
  for (const [field, value] of [["#cardNumber", CARDS[card]], ["#cardExpiry", "1240"], ["#cardCvc", "123"], ["#billingName", "E2E test"], ["#billingPostalCode", "10001"]] as const) {
    if (await page.locator(field).isVisible()) await page.locator(field).fill(value);
  }
  // It would keep the card for later, and ask for a phone.
  const keeps = page.locator("#enableStripePass");
  if (await keeps.isChecked().catch(() => false)) await keeps.uncheck({ force: true });
  await s.shot("the test card, before paying");
  await page.getByTestId("hosted-payment-submit-button").click({ timeout: PAGE_MS });
  await s.wait(card === "pays" ? "Stripe to take the card" : "Stripe to decline the card", async () => {
    if (await asksForPerson(x)) throw new Waiting("a person at Stripe's page: it asks for one before it takes a card, and these runs don't get around that");
    if (new URL(page.url()).hostname !== STRIPE) {
      if (card === "declined") throw new Error("Stripe took a card that it should decline");
      return true;
    }
    const declined = page.getByText(/card (was|has been) declined/i).first();
    if (!(await declined.isVisible())) return undefined;
    if (card === "pays") throw new Error("Stripe declined the card that pays");
    await s.shot("the card is declined");
    return true;
  }, 2 * PAGE_MS);
}

/** Leaves Stripe's page by its own way back. */
export const leavesCardPage = (x: Person): Promise<void> => x.page.getByRole("link", { name: /back/i }).first().click({ timeout: PAGE_MS });
