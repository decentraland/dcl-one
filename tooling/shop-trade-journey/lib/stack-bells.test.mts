import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { request } from "node:https";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rightBells, type Bell, type StoredNotice } from "./stack-bells.mts";
import { noActions } from "./stack-browser.mts";
import { gateway, type Store } from "./stack-gateway.mts";
import { tradePath } from "./stack-intent.mts";
import { Lifetime } from "./stack-life.mts";
import type { Notice } from "./notifications.mts";
import { saleFor } from "./stack-plan.mts";
import { relayPath } from "./stack-send.mts";

const sites = "https://127.0.0.1:8008", collection = "0x" + "1".repeat(40), a = "0x" + "A".repeat(40), b = "0x" + "b".repeat(40);

test("only the bells need a sale first, and it is the offer that A accepts", () => {
  assert.equal(saleFor("UC-34a"), "UC-18a");
  for (const id of ["UC-34b", "UC-18a", "--prove-34a", "UC-35a", "", "constructor", undefined]) assert.equal(saleFor(id), undefined);
});

function right() {
  const token = sites + "/shop/contracts/" + collection + "/tokens/1";
  const notice = (id: string, type: string, title: string, link = token) =>
    ({ id, type, metadata: { title, link, price: String(10n ** 18n) } }) as Notice;
  const sold = notice("2", "item_sold", "Item Sold"), bid = notice("1", "bid_received", "Bid Received", sites + "/shop/account?section=bids");
  const accepted = notice("3", "bid_accepted", "Bid Accepted");
  const bell = (address: string, inbox: Notice[]): Bell =>
    ({ address, inbox, listed: inbox.map(n => n.id), rows: inbox.map(n => n.metadata.title + "\nStore 1") });
  const row = (address: string, { id, type, metadata }: Notice): StoredNotice =>
    ({ id, type, address: address.toLowerCase(), title: metadata.title!, link: metadata.link! });
  return { stored: [row(b, accepted), row(a, sold), row(a, bid)], a: bell(a, [sold, bid]), b: bell(b, [accepted]) };
}

test("the bells pass only with the three notifications of the sale, each for its own person", () => {
  const verify = ({ stored, a, b }: ReturnType<typeof right>) => rightBells(sites, collection, stored, a, b);
  verify(right());
  const wrong: Record<string, (x: ReturnType<typeof right>) => void> = {
    "one missing in the database": x => x.stored.pop(),
    "one more in the database, for someone else": x => x.stored.push({ ...x.stored[0], id: "4", address: collection }),
    "the same one twice in the database": x => x.stored.push(x.stored[0]),
    "another person's in the database": x => { x.stored[0].address = a.toLowerCase(); },
    "another kind in the database": x => { x.stored[1].type = "royalties_earned"; },
    "another title in the database": x => { x.stored[1].title = "Sold"; },
    "another link in the database": x => { x.stored[1].link = sites; },
    "one missing in the bell": x => { x.a.listed.pop(); x.a.rows.pop(); },
    "a row missing in the panel": x => x.a.rows.pop(),
    "one more row in the panel": x => x.b.rows.push("Bid Accepted"),
    "another one in the bell": x => { x.b.listed[0] = "4"; },
    "the bell in another order": x => x.a.listed.reverse(),
    "another title in the panel": x => { x.a.rows[0] = "Bid Received"; },
    "the two bells swapped": x => { [x.a, x.b] = [x.b, x.a]; },
    // Here the bell, the inbox and the database agree, and all three are wrong.
    "no notice of the offer anywhere": x => { x.stored.pop(); for (const list of [x.a.inbox, x.a.listed, x.a.rows]) list.pop(); },
    "the seller's twice everywhere": x => { const n = { ...x.a.inbox[0], id: "4" }; x.a.inbox.push(n); x.a.listed.push("4"); x.a.rows.push("Item Sold"); x.stored.push({ ...x.stored[1], id: "4" }); },
  };
  for (const [name, change] of Object.entries(wrong)) {
    const x = right();
    change(x);
    assert.throws(() => verify(x), name);
  }
});

test("while the bells are read, any write stops the run, also marking one as read", () => {
  const ask = (method: string) => ({ method: () => method, postData: () => "{}" });
  for (const [method, path] of [["PUT", "/notifications/read"], ["POST", relayPath], ["POST", tradePath], ["POST", "/rpc/amoy"]]) {
    const stopped: string[] = [], quiet = noActions(sites, error => stopped.push(error.message), "while reading the bells");
    assert.ok(quiet.reads(ask("GET"), new URL(sites + "/notifications/notifications?limit=50")));
    assert.equal(quiet.reads(ask(method), new URL(sites + path)), false);
    assert.deepEqual(stopped, ["Write while reading the bells"]);
    assert.throws(() => quiet.finish(), /asked for an action/);
  }
});

test("a request that the wallet refuses is counted, and stops the bells", t => {
  const said = t.mock.method(console, "log", () => {});
  const stopped: string[] = [], quiet = noActions(sites, error => stopped.push(error.message), "while reading the bells");
  assert.throws(() => quiet.wallet(), /^Error: Wallet request while reading the bells$/);
  assert.deepEqual(stopped, ["Wallet request while reading the bells"]);
  assert.throws(() => quiet.finish(), /asked for an action/);
  assert.deepEqual(said.mock.calls.map(c => c.arguments), [["Refused wallet requests", 1, "writes", 0]]);
});

test("the gateway takes the sale before the pages open, and nothing after", async t => {
  const root = mkdtempSync(join(tmpdir(), "bells-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const life = new Lifetime();
  await life.run(async () => {
    const asked: string[] = [];
    const api = createServer((req, res) => { asked.push(req.method + " " + req.url); req.resume(); res.end("{}"); }).listen(0, "127.0.0.1");
    await once(api, "listening");
    life.own(() => { api.close(); api.closeAllConnections(); });
    const { port: shop } = api.address() as { port: number };
    let pages: number | undefined, spent = false, refused = 0;
    const admit = () => { if (spent) throw Error("The sale is over"); return "ticket"; };
    const gate = { admit, admitTrade: admit, refuse: () => { refused++; } } as unknown as Store["gate"];
    const port = await gateway(life, root, shop, shop, () => pages, "test", gate);
    const origin = "https://127.0.0.1:" + port;
    const ask = (method: string, path: string, headers = {}) => new Promise<number>(resolve => {
      const req = request({ host: "127.0.0.1", port, path, method, ca: readFileSync(join(root, "cert")), agent: false,
        headers: { "content-type": "application/json", ...headers } }, res => { res.resume(); resolve(res.statusCode!); });
      req.end(method === "GET" ? undefined : "{}");
    });
    const inbox = "/notifications/notifications?limit=50", signed = { "x-identity-auth-chain-0": "{}" };
    assert.deepEqual([await ask("POST", tradePath), await ask("POST", relayPath), await ask("GET", "/shop"), await ask("GET", inbox, signed)], [200, 200, 403, 403]);
    assert.equal(asked.length, 2);
    pages = shop;
    spent = true;
    assert.deepEqual([await ask("GET", "/shop"), await ask("GET", inbox, signed)], [200, 200]);
    for (const headers of [{}, { origin }]) for (const path of [tradePath, relayPath]) assert.equal(await ask("POST", path, headers), 403);
    assert.equal(refused, 4);
    for (const [method, path, headers] of [["GET", inbox, {}], ["PUT", "/notifications/read", signed], ["PUT", "/notifications/notifications", signed]] as const)
      assert.equal(await ask(method, path, headers), 403);
    assert.equal(asked.length, 4);
  });
});
