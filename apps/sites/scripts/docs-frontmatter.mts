// The front matter the docs generator reads: top-level `key: value` fields, including YAML block
// scalars (`key: >-` or `key: |` followed by indented lines), which GitBook writes for long values.

// A block scalar header: `>` or `|`, then a chomping indicator and an indentation indicator in
// either order (`>-`, `|2`, `>2-`, `|-2`), then an optional comment.
const HEADER = /^([>|])(?:[+-]([1-9])?|([1-9])[+-]?)?(?:\s+#.*)?\s*$/;

const leadingSpaces = (line: string) => line.length - line.replace(/^ +/, "").length;

/** A block's lines without their indentation; the block ends at the first line indented less. */
function blockLines(lines: string[], explicit: number | undefined): string[] {
  const first = lines.find((line) => line.trim());
  const indent = explicit ?? (first === undefined ? 0 : leadingSpaces(first));
  if (indent === 0) return [];
  const out: string[] = [];
  for (const line of lines) {
    if (!line.trim()) out.push(line.length > indent ? line.slice(indent) : "");
    else if (leadingSpaces(line) < indent) break;
    else out.push(line.slice(indent));
  }
  while (out.length && !out[out.length - 1].trim()) out.pop();
  return out;
}

/**
 * YAML folding: a line break between two lines of text is a space, each empty line between them is
 * a line break, and the breaks around a more-indented line are kept.
 */
function fold(lines: string[]): string {
  let out = "";
  let empty = 0;
  let previousIndented: boolean | null = null;
  for (const line of lines) {
    if (line === "") {
      empty++;
      continue;
    }
    const indented = /^[ \t]/.test(line);
    if (previousIndented === null) out += "\n".repeat(empty);
    else if (indented || previousIndented) out += "\n".repeat(empty + 1);
    else out += empty ? "\n".repeat(empty) : " ";
    out += line;
    previousIndented = indented;
    empty = 0;
  }
  return out;
}

/**
 * A top-level field's text, or null when the field is absent, empty or only whitespace. The text is
 * trimmed, so a block's chomping indicator (`-`, `+`) is read and changes nothing.
 */
export function fmField(fm: string, key: string): string | null {
  const lines = fm.replaceAll("\r\n", "\n").split("\n");
  const start = lines.findIndex((line) => line.startsWith(`${key}:`));
  if (start === -1) return null;
  const inline = lines[start].slice(key.length + 1).trim();
  const header = inline.match(HEADER);
  if (!header) return inline.replace(/^["']|["']$/g, "").trim() || null;

  const explicit = header[2] ?? header[3];
  const block = blockLines(lines.slice(start + 1), explicit ? Number(explicit) : undefined);
  const value = header[1] === "|" ? block.join("\n") : fold(block);
  return value.trim() || null;
}
