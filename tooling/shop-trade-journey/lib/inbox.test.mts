import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Duplex } from "node:stream";
import { codeIn, inboxFrom, linesOf, sentTo, watchFor, type Inbox } from "./inbox.mts";

const INBOX: Inbox = { address: "tests@example.com", host: "imap.example.com", user: "tests@example.com", password: 'not "a" real\\one' };
const TO = "tests+a1@example.com";
const mail = (o: { to?: string; subject?: string; type?: string; how?: string; body?: string } = {}) =>
  [`To: ${o.to ?? TO}`, `Subject: ${o.subject ?? "Sign in"}`, `Content-Type: ${o.type ?? "text/plain; charset=utf-8"}`, ...(o.how ? [`Content-Transfer-Encoding: ${o.how}`] : []), "", o.body ?? "Your code is 123456."].join("\r\n");

/** A mail server with these messages, by their number. `asked`: every command it got. */
function server(mails: Record<number, string>, { next = 10, refuses = "", silentAfter = "" } = {}) {
  const asked: string[] = [];
  const open = async () => {
    const socket = new Duplex({
      read() {},
      write(chunk: Buffer, _enc, done) {
        done();
        const [tag, ...rest] = chunk.toString("latin1").trimEnd().split(" ");
        const text = rest.join(" ");
        asked.push(text);
        if (silentAfter && text.startsWith(silentAfter)) return void socket.destroy();
        const say = (...lines: string[]) => lines.forEach((l) => socket.push(Buffer.from(`${l}\r\n`, "latin1")));
        if (refuses && text.startsWith(refuses)) return say(`${tag} NO refused: ${text}`);
        if (text.startsWith("EXAMINE")) say("* 3 EXISTS", `* OK [UIDNEXT ${next}] Predicted next UID.`);
        // As a real one does, "n:*" always holds the last message.
        if (text.startsWith("UID SEARCH")) say(`* SEARCH ${Object.keys(mails).join(" ")}`);
        const id = text.match(/^UID FETCH (\d+)/)?.[1];
        // In pieces, so a message arrives over several reads.
        if (id) for (const piece of [`* 1 FETCH (UID ${id} BODY[] {${mails[Number(id)]!.length}}\r\n`, mails[Number(id)]!.slice(0, 40), mails[Number(id)]!.slice(40), ")\r\n"]) socket.push(Buffer.from(piece, "latin1"));
        say(`${tag} OK done`);
      },
    });
    socket.push("* OK ready\r\n");
    return socket;
  };
  return { asked, open };
}

describe("inboxFrom", () => {
  const env = { E2E_INBOX_ADDRESS: INBOX.address, E2E_INBOX_HOST: INBOX.host, E2E_INBOX_USER: INBOX.user, E2E_INBOX_PASSWORD: "example" };
  it("is none with nothing set, and says what is missing by name only", () => {
    assert.equal(inboxFrom({}), null);
    assert.deepEqual(inboxFrom(env), { ...INBOX, password: "example" });
    assert.throws(() => inboxFrom({ ...env, E2E_INBOX_PASSWORD: " " }), { message: "the inbox also needs E2E_INBOX_PASSWORD" });
  });
  it("refuses an address with a tag of its own", () => assert.throws(() => inboxFrom({ ...env, E2E_INBOX_ADDRESS: TO }), /no \+tag/));
});

describe("linesOf", () => {
  it("goes on with a line after its literal, and leaves one that hasn't come whole", () => {
    assert.deepEqual(linesOf("* 1 FETCH (BODY[] {4}\r\na\r\nb)\r\n* 2"), { lines: [{ text: "* 1 FETCH (BODY[] {4})", literals: ["a\r\nb"] }], rest: 30 });
    assert.deepEqual(linesOf("* 1 FETCH (BODY[] {9}\r\na\r\n"), { lines: [], rest: 0 });
  });
});

describe("codeIn", () => {
  it("reads it in the subject, encoded or not", () => {
    assert.equal(codeIn(mail({ subject: "123456 is your code", body: "Hello" })), "123456");
    assert.equal(codeIn(mail({ subject: "=?UTF-8?Q?123456_is_your_code?=", body: "Hello" })), "123456");
    assert.equal(codeIn(mail({ subject: `=?UTF-8?B?${Buffer.from("Code: 123456").toString("base64")}?=`, body: "Hello" })), "123456");
  });
  it("reads it in the text, however it is encoded, and not in a color or a longer number", () => {
    const html = '<style>p{color:#000000}</style><p style="color:#111111">Order 20261228</p><b>123456</b>';
    assert.equal(codeIn(mail({ type: "text/html", body: html })), "123456");
    assert.equal(codeIn(mail({ type: "text/html", how: "base64", body: Buffer.from(html).toString("base64") })), "123456");
    assert.equal(codeIn(mail({ how: "quoted-printable", body: "Your code: 123=\r\n456" })), "123456");
    const parts = `--x\r\nContent-Type: text/plain\r\n\r\nCode 123456\r\n--x\r\nContent-Type: text/html\r\n\r\n${html}\r\n--x\r\nContent-Type: image/png\r\n\r\n654321\r\n--x--`;
    assert.equal(codeIn(mail({ type: 'multipart/alternative; boundary="x"', body: parts })), "123456");
  });
  it("doesn't choose between two", () => {
    assert.equal(codeIn(mail({ body: "123456 or 654321" })), null);
    assert.equal(codeIn(mail({ body: "no code" })), null);
  });
});

describe("sentTo", () => {
  it("takes the exact address, alone", () => {
    assert.equal(sentTo(mail({ to: `Tests <${TO.toUpperCase()}>` }), TO), true);
    for (const to of [INBOX.address, "tests+a12@example.com", `${TO}, jane.doe@example.com`]) assert.equal(sentTo(mail({ to }), TO), false, to);
  });
});

describe("watchFor", () => {
  it("reads the code of the mail that came to the address since, and changes nothing in the inbox", async () => {
    const { asked, open } = server({ 9: mail({ body: "Your code is 999999." }), 10: mail({ to: "tests+b2@example.com", body: "Your code is 888888." }), 11: mail() });
    const watch = await watchFor(INBOX, TO, { open, everyMs: 1 });
    assert.equal((await watch.code(1000)).code, "123456");
    watch.close();
    assert.equal(asked[0], 'LOGIN "tests@example.com" "not \\"a\\" real\\\\one"');
    assert.deepEqual(asked.slice(1), ["EXAMINE INBOX", "NOOP", `UID SEARCH UID 10:* TO "${TO}"`, "UID FETCH 10 (UID BODY.PEEK[])", "UID FETCH 11 (UID BODY.PEEK[])"]);
  });
  it("doesn't take the code of an earlier request that comes late", async () => {
    const dated = (ms: number, code: string) => `Date: ${new Date(Date.now() + ms).toUTCString()}\r\n` + mail({ body: `Your code is ${code}.` });
    const { open } = server({ 10: dated(-20_000, "999999"), 11: dated(-3_000, "123456") });
    const watch = await watchFor(INBOX, TO, { open, everyMs: 1 });
    assert.equal((await watch.code(1000)).code, "123456");
    watch.close();
  });
  it("says so when none comes, and reads a mail once", async () => {
    const { asked, open } = server({ 10: mail({ body: "Welcome" }) });
    const watch = await watchFor(INBOX, TO, { open, everyMs: 1 });
    await assert.rejects(watch.code(60), /no code came to the inbox/);
    watch.close();
    assert.equal(asked.filter((a) => a.startsWith("UID FETCH")).length, 1);
  });
  it("keeps the password out of an error", async () => {
    await assert.rejects(watchFor(INBOX, TO, server({}, { refuses: "LOGIN" })), { message: "the mail server refused the sign-in to the inbox" });
    await assert.rejects(watchFor(INBOX, TO, server({}, { silentAfter: "LOGIN" })), { message: "the mail server closed the connection" });
  });
});
