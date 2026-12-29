// The catalogue's areas about a creator's store, which wait for a creator's wallet, and the bell.
import { byEmail, CREATOR, INBOX, MOCK_CARD, variants, waits } from "./case.mts";
import { inbox, type Notice } from "./notifications.mts";
import { lower, opensBell, PAGE_MS, panelOf, type Scenario } from "./scenarios.mts";

const creator = { a: "sells its collection" };
const STORE = [
  ...variants("UC-22", "Put a new item on sale", [
    waits("a", "the first of a collection", CREATOR, "A has an approved collection, with nothing on sale", "In My store, A enables the Shop, sets a price in Credits and signs", "B can find it and buy it", creator),
    waits("b", "another item", CREATOR, "A's collection already sells in the Shop", "In My store, A sets a price in Credits and signs once", "B can find it and buy it", creator),
    waits("c", "B buys it with Credits, and A is notified", `${CREATOR}, and ${MOCK_CARD}`, "A has an item on sale", "B buys it with Credits", "B owns it, and A's bell says that it was sold", creator),
    byEmail("d", "an email account as the creator", `${INBOX}, and ${CREATOR}`, ["A signs in with the code from the email", "A puts an item on sale", "B can find it and buy it"], "sells its collection"),
    waits("e", "give copies of it away", CREATOR, "A's collection has an item with copies left", "In My store, A issues copies to B, and its wallet pays", "B owns them, and the item has fewer left", creator),
    waits("f", "a wearable and an emote at once", CREATOR, "A has two items that aren't on sale", "In My store, A sets both prices and signs", "B can find both", creator),
  ]),
  ...variants("UC-23", "Change a new item", [
    waits("a", "change its price", CREATOR, "A has an item on sale", "In Create, A uses Edit price", "B sees the new price", creator),
    waits("b", "take it down", CREATOR, "A has an item on sale", "In Create, A uses Remove from sale", "B can't buy it any more", creator),
    waits("c", "move listings from before to the Shop", `${CREATOR}, and listings from before the marketplace of today`, "A sells items the old way", "In My store, A moves them", "They sell at the same prices", creator),
  ]),
  ...variants("UC-24", "Run a discount", [
    waits("a", "create it", CREATOR, "A has an item on sale, priced in Credits", "In My store, A creates a discount and signs", "B sees the struck price and pays the lower one", creator),
    waits("b", "end it before its time", CREATOR, "A has a discount running", "A ends it, and its wallet pays", "B sees the full price again", creator),
    byEmail("c", "an email account starts one", `${INBOX}, and ${CREATOR}`, ["A signs in with the code from the email", "A creates a discount", "B sees the struck price and pays the lower one"], "sells its collection"),
  ]),
];

const BELL = variants("UC-34", "The bell", [
  {
    v: "a", title: "each notification once, for the right person", roles: { a: "reads its bell", b: "reads its bell" },
    note: "Reads those that earlier runs caused. A new one needs a pass that spends gas.",
    steps: (c) => [c.a, c.b].map((x) => ({
      name: `${x.name}'s bell has each of its notifications once, and none of anyone else's`, part: "then" as const,
      actor: x.name,
      onFailure: "goes on" as const,
      async run(s) {
        const listed = await opensBell(c, x, s);
        const all = (await inbox(x.key, c.sites)) as (Notice & { address: string })[];
        if (!all.length) throw new Error("it has none");
        const others = all.filter((n) => lower(n.address) !== lower(x.address));
        if (others.length) throw new Error(`${others.length} of them are someone else's`);
        const told = all.map((n) => [n.type, n.timestamp, n.metadata.link, n.metadata.price].join("|"));
        if (new Set(told).size !== told.length) throw new Error(`${told.length - new Set(told).size} are there twice`);
        const rows = await panelOf(x).getByRole("listitem").allInnerTexts();
        if (rows.length !== listed.length) throw new Error(`the panel shows ${rows.length}, and the page's list has ${listed.length}`);
        listed.forEach((n, i) => {
          if (!rows[i]!.includes(n.metadata.title ?? "")) throw new Error(`number ${i + 1} should be “${n.metadata.title}”`);
        });
        const kinds = [...new Set(all.map((n) => n.type))].map((type) => `${all.filter((n) => n.type === type).length} ${type}`);
        return `${all.length}: ${kinds.join(", ")}`;
      },
    })),
  },
  {
    v: "b", title: "marked as read, it stays read", roles: { a: "reads its bell" },
    steps(c) {
      let id!: string;
      return [
        {
          name: "A marks one as read", part: "when",
          actor: "A",
          async run(s) {
            const listed = await opensBell(c, c.a, s);
            const at = listed.findIndex((n) => !n.read);
            if (at < 0) throw new Error("A has none unread: it needs a pass that spends gas");
            id = listed[at]!.id;
            const row = panelOf(c.a).getByRole("listitem").nth(at);
            await row.scrollIntoViewIfNeeded();
            const answered = c.a.page.waitForResponse((r) => r.request().method() !== "GET" && new URL(r.url()).pathname.endsWith("/notifications/read"), { timeout: PAGE_MS });
            // The press below can fail first, and then nobody waits for this one.
            answered.catch(() => {});
            await row.getByRole("button", { name: /^Mark as read/ }).click();
            if (!(await answered).ok()) throw new Error("the site refused it");
            return `“${listed[at]!.metadata.title}”, with ${listed.filter((n) => !n.read).length} unread before`;
          },
        },
        {
          name: "It is still read after a reload", part: "then",
          actor: "A",
          async run(s) {
            const listed = await opensBell(c, c.a, s);
            const at = listed.findIndex((n) => n.id === id);
            if (!listed[at]?.read) throw new Error("it is unread again");
            if (await panelOf(c.a).getByRole("listitem").nth(at).getByRole("button", { name: /^Mark as read/ }).count()) throw new Error("the panel shows it as unread");
            return `${listed.filter((n) => !n.read).length} unread now`;
          },
        },
      ];
    },
  },
  waits("c", "its link opens the right page", "two settings of the site: its notifications link to another site", "A has a notification", "A presses it", "Its page opens on this site", { a: "reads its bell" }),
]);

export const CREATOR_AND_BELL: readonly Scenario[] = [...STORE, ...BELL];
