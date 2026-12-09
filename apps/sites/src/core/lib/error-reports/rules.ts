// What makes a page error an event of Sites' Sentry project, and what an event may carry. Pure: no SDK, no window.

import { clip, eventFrames, isUncaught, scrubCredentials, stripEvent, type PageError, type ReportEvent } from "@explorer-core/lib/errorReportsCommon";

import { withoutSensitivePath } from "../telemetry/track";

/** The web Explorer's own paths (the shell and its app document): their errors are the Explorer's reporter's, never Sites'. */
const EXPLORER_PATH = /^\/play(\/|$)/i;

export function isExplorerPath(pathname: string): boolean {
  return EXPLORER_PATH.test(pathname);
}

export type Area = "landing" | "discovery" | "shop" | "create" | "docs" | "auth" | "other";

const AREAS: Array<[RegExp, Area]> = [
  [/^\/?$/, "landing"],
  [/^\/(whats-on|discover|places|events|explorer-map|social|communities)(\/|$)/i, "discovery"],
  [/^\/(shop|shop-native|marketplace|marketplace-native)(\/|$)/i, "shop"],
  [/^\/(create|creator-hub|builder)(\/|$)/i, "create"],
  [/^\/docs(\/|$)/i, "docs"],
  [/^\/auth(\/|$)/i, "auth"],
];

/** The part of the site a path belongs to; it names no id or query of the path. */
export function areaOf(pathname: string): Area {
  return AREAS.find(([pattern]) => pattern.test(pathname))?.[1] ?? "other";
}

// Shapes of secrets a message can carry: a wallet signature, a bearer token, a 32-byte key, a word that names a secret.
const SIGNATURE = /0x[a-fA-F0-9]{130}\b/g;
const JWT = /eyJ[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+)*/g;
const HEX32 = /0x[a-fA-F0-9]{64}\b/g;
const SECRET_WORD = /[A-Za-z0-9-]*secret[A-Za-z0-9-]*/gi;

/** Redacts the secret-shaped parts of free text (the log line of the creators flows and this reporter share it). */
export function redactSecrets(input: string): string {
  return input.replace(SIGNATURE, "<signature>").replace(JWT, "<jwt>").replace(SECRET_WORD, "<secret>").replace(HEX32, "<hex32>");
}

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;
// A URL's query and fragment carry session, checkout and referral values: none of them is kept.
const URL_TAIL = /(\b[a-z][a-z0-9+.-]*:\/\/[^\s?#"'`)<>]*)[?#][^\s"'`)<>]*/gi;

/** A message as Sites may send it: no credentials, e-mail address, query or fragment, and no key a path carries. */
export function scrubSitesText(text: string): string {
  return withoutSensitivePath(redactSecrets(scrubCredentials(text)).replace(URL_TAIL, "$1").replace(EMAIL, "<email>"));
}

/** The file of a frame without its query or fragment: the file of an inline script is the page's own address. */
const bareFile = (file: string): string => file.replace(/[?#].*$/, "");

function originOf(file: string): string | undefined {
  try {
    // a file or an extension has no origin, which the URL standard writes "null"
    const { origin } = new URL(file);
    return origin === "null" ? undefined : origin;
  } catch {
    return undefined;
  }
}

const URL_IN_TEXT = /\b[a-z][a-z0-9+.-]*:\/\/[^\s)'"<>]+/gi;

/** Whether an error was raised by a script of one of `origins`, by the place it names; a caught error always is. */
export function isOwnError(error: PageError, origins: readonly string[]): boolean {
  if (error.kind === "caught") return true;
  const stack = (error.error as { stack?: unknown } | null)?.stack;
  const places = [typeof stack === "string" ? stack : "", error.filename ?? ""].join("\n");
  return Array.from(places.matchAll(URL_IN_TEXT)).some(([place]) => origins.includes(originOf(place) ?? ""));
}

/** The event as it may be sent, scrubbed, or null: an uncaught error counts only when a frame of its stack is from one of `origins`. */
export function reviewSitesEvent<E extends ReportEvent>(event: E, origins: readonly string[]): E | null {
  const edited = stripEvent(event, scrubSitesText);
  if (isUncaught(edited.exception?.values?.[0]?.mechanism?.type) && !eventFrames(edited).some((file) => origins.includes(originOf(file) ?? ""))) {
    return null;
  }
  if (edited.extra) {
    edited.extra = Object.fromEntries(Object.entries(edited.extra).map(([key, value]) => [key, typeof value === "string" ? clip(scrubSitesText(value)) : value]));
  }
  if (edited.exception?.values) {
    edited.exception = {
      ...edited.exception,
      values: edited.exception.values.map((value) =>
        value.stacktrace?.frames
          ? { ...value, stacktrace: { ...value.stacktrace, frames: value.stacktrace.frames.map(({ abs_path, ...frame }) => (frame.filename ? { ...frame, filename: bareFile(frame.filename) } : frame)) } }
          : value,
      ),
    };
  }
  return edited;
}
