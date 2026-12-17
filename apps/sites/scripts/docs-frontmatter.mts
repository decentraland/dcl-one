// The front matter the docs generator reads: top-level `key: value` fields, including YAML block
// scalars (`key: >-` or `key: |` followed by indented lines), which GitBook writes for long values.

const BLOCK = /^([>|])([+-]?)\d?\s*(?:#.*)?$/;

/** A top-level field's text, or null when the field is absent or empty. */
export function fmField(fm: string, key: string): string | null {
  const lines = fm.replaceAll("\r\n", "\n").split("\n");
  const start = lines.findIndex((line) => line.startsWith(`${key}:`));
  if (start === -1) return null;
  const inline = lines[start].slice(key.length + 1).trim();
  const block = inline.match(BLOCK);
  if (!block) return inline.replace(/^["']|["']$/g, "") || null;

  const body: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line.trim() && !/^\s/.test(line)) break;
    body.push(line);
  }
  const indent = Math.min(...body.filter((line) => line.trim()).map((line) => line.match(/^\s*/)![0].length));
  const text = body.map((line) => line.slice(indent).trimEnd());
  // Folded (`>`): a line break is a space and a blank line a paragraph break. Literal (`|`): as written.
  const value = block[1] === "|" ? text.join("\n") : text.join("\n").replace(/([^\n])\n(?!\n)/g, "$1 ").replace(/\n+/g, "\n");
  return value.trim() || null;
}
