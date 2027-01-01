const HTML_START = /<!doctype html|<html[\s>]|<head[\s>]|<body[\s>]/i;
const HTML_END = '</html>';
const STATUS = /\b(?:status|HTTP|answered)[\s:=]*([1-5]\d{2})\b/i;

const ENTITIES: Record<string, string> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&nbsp;': ' ',
};

const toPlainText = (html: string) =>
  html
    .replace(/<[^>]*>/g, ' ')
    .replace(/&(?:amp|lt|gt|quot|#39|nbsp);/g, entity => ENTITIES[entity])
    .replace(/\s+/g, ' ')
    .trim();

/** The HTTP status an error text names, or `undefined` when it names none. */
export function getHttpStatus(text: string): number | undefined {
  const status = STATUS.exec(text)?.[1];
  return status ? Number(status) : undefined;
}

/** Sums up an error page by its title, such as "504: Gateway time-out" or "502 Bad Gateway". */
function summarizePage(html: string, hasStatus: boolean): string {
  // Cloudflare puts the site's name first: "dcl.dev | 504: Gateway time-out".
  const title = toPlainText(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? '')
    .split(' | ')
    .pop()!;
  const [, status, reason] = /^(?:([45]\d{2})\b[\s:-]*)?(.*)$/.exec(title)!;
  const summary = [!hasStatus && status ? `HTTP ${status}` : '', reason].filter(Boolean).join(': ');
  // The id the server's operators look the failure up by.
  const rayId = /Ray ID:\s*([0-9a-f]+)/i.exec(toPlainText(html))?.[1];
  return `${summary || 'The server sent an error page'}${rayId ? ` (Cloudflare Ray ID: ${rayId})` : ''}.`;
}

function readMessages(body: unknown): string[] {
  if (typeof body === 'string') return body ? [body] : [];
  if (Array.isArray(body)) return body.flatMap(readMessages);
  if (typeof body !== 'object' || body === null) return [];
  const { errors, message, error } = body as Record<string, unknown>;
  return [errors, message, error].map(readMessages).find(found => found.length > 0) ?? [];
}

function unwrapJson(text: string): string {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}') + 1;
  if (start === -1 || end <= start) return text;
  try {
    const messages = readMessages(JSON.parse(text.slice(start, end)));
    return messages.length > 0
      ? `${text.slice(0, start)}${messages.join('\n')}${text.slice(end)}`
      : text;
  } catch {
    return text;
  }
}

/**
 * Makes an error text that embeds a server's raw answer readable: an HTML error page becomes its
 * title, and a JSON body the messages it carries. Any other text is left as it is.
 */
export function toReadableError(text: string): string {
  const start = text.search(HTML_START);
  if (start === -1) return unwrapJson(text);
  const before = text.slice(0, start);
  const closing = text.toLowerCase().lastIndexOf(HTML_END);
  const end = closing === -1 ? text.length : closing + HTML_END.length;
  const page = summarizePage(text.slice(start, end), getHttpStatus(before) !== undefined);
  return `${before}${page}${text.slice(end).replace(/^\s+/, ' ')}`.trim();
}
