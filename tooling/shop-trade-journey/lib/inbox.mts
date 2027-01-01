// The codes that the site mails when someone signs in by email, read over IMAP from an inbox of the tests' own. It is
// opened to be read only: nothing there is marked, moved or deleted. Only mail sent to the exact address that asked, and
// that came after it asked, is looked at. Neither the password nor a code is ever part of an error.
import { connect } from "node:tls";
import type { Duplex } from "node:stream";

export type Inbox = { address: string; host: string; user: string; password: string };
const NAMES = ["E2E_INBOX_ADDRESS", "E2E_INBOX_HOST", "E2E_INBOX_USER", "E2E_INBOX_PASSWORD"] as const;

/** The inbox the settings name, or null when they name none. */
export function inboxFrom(env: Partial<Record<(typeof NAMES)[number], string>>): Inbox | null {
  const [address, host, user, password] = NAMES.map((n) => env[n]?.trim() ?? "") as [string, string, string, string];
  if (![address, host, user, password].some(Boolean)) return null;
  const missing = NAMES.filter((n) => !env[n]?.trim());
  if (missing.length) throw new Error(`the inbox also needs ${missing.join(" and ")}`);
  if (!/^[^\s@+"]+@[^\s@"]+$/.test(address)) throw new Error("E2E_INBOX_ADDRESS must be an email address with no +tag");
  return { address, host, user, password };
}

/** One line of an answer, with the raw text of the literals in it. */
type Line = { text: string; literals: string[] };

/** The lines that `buffer` holds whole, and where the rest starts. A line that ends in {n} goes on after n bytes. */
export function linesOf(buffer: string): { lines: Line[]; rest: number } {
  const lines: Line[] = [];
  let rest = 0;
  for (let at = 0, line: Line = { text: "", literals: [] }; ; ) {
    const end = buffer.indexOf("\r\n", at);
    if (end < 0) return { lines, rest };
    line.text += buffer.slice(at, end);
    at = end + 2;
    const size = line.text.match(/\{(\d+)\}$/);
    if (size) {
      if (buffer.length < at + Number(size[1])) return { lines, rest };
      line.literals.push(buffer.slice(at, (at += Number(size[1]))));
      continue;
    }
    lines.push(line);
    line = { text: "", literals: [] };
    rest = at;
  }
}

const ANSWER_MS = 20_000;
const quoted = (text: string) => `"${text.replace(/[\\"]/g, "\\$&")}"`;

/** A conversation with the mail server. `what` names a command in an error, since the command can hold the password. */
function talk(socket: Duplex) {
  let buffer = "", asked = 0, broke: Error | null = null;
  let wake = () => {};
  socket.on("data", (d: Buffer) => ((buffer += d.toString("latin1")), wake()));
  socket.on("error", (e) => ((broke = new Error(`the mail server's connection broke (${(e as NodeJS.ErrnoException).code ?? "no reason given"})`)), wake()));
  socket.on("close", () => ((broke ??= new Error("the mail server closed the connection")), wake()));
  async function until(done: (line: Line) => boolean, what: string): Promise<Line[]> {
    const got: Line[] = [];
    for (const end = Date.now() + ANSWER_MS; ; ) {
      const { lines, rest } = linesOf(buffer);
      const last = lines.findIndex(done);
      if (last >= 0) {
        // One answer at a time is asked for, so nothing after it is waited for.
        buffer = buffer.slice(rest);
        return [...got, ...lines.slice(0, last + 1)];
      }
      got.push(...lines);
      buffer = buffer.slice(rest);
      if (broke) throw broke;
      if (Date.now() >= end) throw new Error(`the mail server didn't answer to ${what} in ${ANSWER_MS / 1000} s`);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.max(1, end - Date.now()));
        wake = () => (clearTimeout(timer), resolve());
      });
    }
  }
  return {
    greeting: () => until((l) => l.text.startsWith("* OK"), "the connection"),
    async command(text: string, what: string): Promise<Line[]> {
      const tag = `a${++asked}`;
      socket.write(`${tag} ${text}\r\n`);
      const lines = await until((l) => l.text.startsWith(`${tag} `), what);
      if (!lines.at(-1)!.text.startsWith(`${tag} OK`)) throw new Error(`the mail server refused ${what}`);
      return lines;
    },
    end: () => socket.destroy(),
  };
}

const header = (mail: string, name: string) => mail.split("\r\n\r\n")[0]!.replace(/\r\n[ \t]+/g, " ").match(new RegExp(`^${name}:(.*)$`, "im"))?.[1]?.trim() ?? "";
const utf8 = (latin1: string) => Buffer.from(latin1, "latin1").toString("utf8");
const unquoted = (text: string) => text.replace(/=\r?\n/g, "").replace(/=([0-9A-F]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
/** A header's words, each of which can be encoded. */
const words = (text: string) =>
  text.replace(/\?=\s+=\?/g, "?==?").replace(/=\?[^?]+\?([bq])\?([^?]*)\?=/gi, (_, how: string, is: string) => utf8(how.toLowerCase() === "b" ? Buffer.from(is, "base64").toString("latin1") : unquoted(is.replaceAll("_", " "))));

/** What a person reads in `mail`: its parts of text, without the tags and styles. */
function readable(mail: string): string {
  const split = mail.indexOf("\r\n\r\n");
  const body = split < 0 ? "" : mail.slice(split + 4);
  const type = header(mail, "content-type");
  const boundary = type.match(/boundary="?([^";]+)"?/i)?.[1];
  if (boundary) return body.split(`--${boundary}`).slice(1, -1).map((part) => readable(part.replace(/^\r\n/, ""))).join("\n");
  if (type && !/^text\//i.test(type)) return "";
  const how = header(mail, "content-transfer-encoding").toLowerCase();
  const text = utf8(how === "base64" ? Buffer.from(body, "base64").toString("latin1") : how === "quoted-printable" ? unquoted(body) : body);
  return /html/i.test(type) ? text.replace(/<(style|head|script)\b[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]*>/g, " ").replace(/&nbsp;/g, " ") : text;
}

/** The six digits of a sign-in code in `mail`, or null when it holds none, or more than one that could be it. */
export function codeIn(mail: string): string | null {
  for (const text of [words(header(mail, "subject")), readable(mail)]) {
    const codes = new Set(text.match(/(?<![\w#.-])\d{6}(?![\w-])/g));
    if (codes.size) return codes.size === 1 ? [...codes][0]! : null;
  }
  return null;
}

/** Whether `mail` was sent to `address` and to nobody else. */
export function sentTo(mail: string, address: string): boolean {
  const to = header(mail, "to").match(/[^\s<>,;:"]+@[^\s<>,;"]+/g) ?? [];
  return to.length === 1 && to[0]!.toLowerCase() === address.toLowerCase();
}

const overTls = (host: string) => new Promise<Duplex>((resolve, reject) => {
  const socket = connect({ host, port: 993, servername: host, timeout: ANSWER_MS }, () => (socket.setTimeout(0), resolve(socket)));
  socket.once("timeout", () => (socket.destroy(), reject(new Error("the mail server didn't take the connection"))));
  socket.once("error", (e: NodeJS.ErrnoException) => reject(new Error(`the mail server didn't take the connection (${e.code ?? "no reason given"})`)));
});

const LATE_MS = 10_000;
export type Watch = { code(timeoutMs?: number): Promise<{ code: string; ms: number }>; close(): void };

/** Watches for the code mailed to `address` from now on: ask for it only once this is ready, then read it with `code`. */
export async function watchFor(inbox: Inbox, address: string, { open = overTls, everyMs = 2000 }: { open?: (host: string) => Promise<Duplex>; everyMs?: number } = {}): Promise<Watch> {
  const server = talk(await open(inbox.host));
  try {
    await server.greeting();
    await server.command(`LOGIN ${quoted(inbox.user)} ${quoted(inbox.password)}`, "the sign-in to the inbox");
    // EXAMINE opens it to be read only, and PEEK leaves a message unread.
    const next = Number((await server.command("EXAMINE INBOX", "opening the inbox")).map((l) => l.text.match(/\[UIDNEXT (\d+)\]/)?.[1]).find(Boolean));
    if (!next) throw new Error("the mail server didn't say where new mail starts");
    const from = Date.now();
    const seen = new Set<number>();
    return {
      async code(timeoutMs = 90_000) {
        for (const end = Date.now() + timeoutMs; Date.now() < end; await new Promise((r) => setTimeout(r, everyMs))) {
          await server.command("NOOP", "asking for new mail");
          const found = await server.command(`UID SEARCH UID ${next}:* TO ${quoted(address)}`, "looking for the code's mail");
          // "n:*" always holds the last message, old as it may be.
          const ids = found.flatMap((l) => l.text.match(/^\* SEARCH(.*)$/)?.[1]?.trim().split(/\s+/).map(Number) ?? []).filter((id) => id >= next && !seen.has(id));
          for (const id of ids) {
            const mail = (await server.command(`UID FETCH ${id} (UID BODY.PEEK[])`, "reading the code's mail")).find((l) => l.text.includes(`UID ${id} `) || l.text.includes(`UID ${id})`))?.literals[0];
            if (!mail) continue;
            seen.add(id);
            // One asked for earlier can come late, and no longer be good. The sender's clock can differ by some seconds.
            const sent = Date.parse(header(mail, "date"));
            const code = sentTo(mail, address) && !(sent < from - LATE_MS) ? codeIn(mail) : null;
            if (code) return { code, ms: Date.now() - from };
          }
        }
        throw new Error(`no code came to the inbox in ${Math.round(timeoutMs / 1000)} s`);
      },
      close: server.end,
    };
  } catch (e) {
    server.end();
    throw e;
  }
}
