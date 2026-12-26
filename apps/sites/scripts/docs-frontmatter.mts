// The front matter the docs generator reads: top-level `key: value` fields, including values that
// continue on the following indented lines, plain, quoted or as a YAML block scalar (`key: >-` or
// `key: |`), which GitBook writes for long values.

// A block scalar header: `>` or `|`, then a chomping indicator and an indentation indicator in
// either order (`>-`, `|2`, `>2-`, `|-2`), then an optional comment.
const HEADER = /^[>|](?:[+-]([1-9])?|([1-9])[+-]?)?(?:\s+#.*)?\s*$/;

// A whole quoted value, over one line or several, then an optional comment.
const QUOTED = /^(?:"((?:[^"\\]|\\.)*)"|'((?:[^']|'')*)')(?:\s+#.*)?\s*$/s;

// The first line under an empty key when the field holds a mapping or a list, not text.
const NESTED = /^(?:[^\s"'][^:]*:|-)(?:\s|$)/;

const leadingSpaces = (line: string) => line.length - line.replace(/^ +/, "").length;

/** A block's lines; the block ends at the first line indented less than it. */
function blockLines(lines: string[], explicit: number | undefined): string[] {
  const first = lines.find((line) => line.trim());
  const indent = explicit ?? (first === undefined ? 0 : leadingSpaces(first));
  if (indent === 0) return [];
  const end = lines.findIndex((line) => line.trim() && leadingSpaces(line) < indent);
  return end === -1 ? lines : lines.slice(0, end);
}

/** The text of a plain or quoted value: what follows the key, then the indented lines under it. */
function flowText(inline: string, following: string[]): string {
  const end = following.findIndex((line) => /^\S/.test(line));
  const under = (end === -1 ? following : following.slice(0, end)).map((line) => line.trim());
  const first = inline || under.find((line) => line) || "";
  if (!inline && NESTED.test(first)) return "";
  const text = [inline, ...under].join("\n").trim();
  const quoted = text.match(QUOTED);
  if (quoted?.[1] !== undefined) return quoted[1].replace(/\\([\n"\\])/g, (_escape, char: string) => (char === "\n" ? "" : char));
  if (quoted) return quoted[2].replaceAll("''", "'");
  // A comment ends a plain value.
  return text.replace(/(?:^|\s)#.*$/s, "");
}

/**
 * A top-level field's text on one line, or null when the field is absent, empty or only whitespace.
 * Every field is shown as one line (a heading, a page lead, an icon name), so line breaks and runs of
 * spaces become one space, and a block's style (`>`, `|`) and chomping (`-`, `+`) change nothing.
 */
export function fmField(fm: string, key: string): string | null {
  const lines = fm.replaceAll("\r\n", "\n").split("\n");
  const start = lines.findIndex((line) => line.startsWith(`${key}:`));
  if (start === -1) return null;
  const inline = lines[start].slice(key.length + 1).trim();
  const following = lines.slice(start + 1);
  const header = inline.match(HEADER);
  const explicit = header?.[1] ?? header?.[2];
  const text = header ? blockLines(following, explicit ? Number(explicit) : undefined).join("\n") : flowText(inline, following);
  return text.replace(/\s+/g, " ").trim() || null;
}
