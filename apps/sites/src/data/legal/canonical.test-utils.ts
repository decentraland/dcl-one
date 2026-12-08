// The semantic tree the legal fixtures were captured as, from a rendered DOM. The same algorithm captured the pinned source and production, so tests and browser checks compare against it.
// Region: the nearest h1 ancestor holding the documents sidebar. Elements keep tag, id, href, target, rel, aria-current, lang and ordered children; svg, script, style, noscript and template are skipped.
// Text: only U+0020, U+0009, U+000A and U+000D collapse to one space, as a line lays out; other code points stay. Generic containers are flattened; an id or lang becomes an {anchor} or {lang} marker.

export type CanonicalNode =
  | { text: string }
  | { anchor: string }
  | { lang: string }
  | {
      tag: string;
      id?: string;
      href?: string;
      target?: string;
      rel?: string;
      "aria-current"?: string;
      lang?: string;
      src?: string;
      alt?: string;
      children: CanonicalNode[];
    };

type RawNode =
  | { text: string }
  | { tag: string; attrs: Record<string, string>; children: RawNode[] };

const GENERIC = new Set([
  "div",
  "span",
  "section",
  "aside",
  "nav",
  "article",
  "main",
  "header",
]);
const SKIP = new Set(["svg", "script", "style", "noscript", "template"]);
const ATTRS = ["id", "href", "target", "rel", "aria-current", "lang"] as const;
type Attr = (typeof ATTRS)[number];
const WS = /[ \t\n\r]+/g;

export function legalRegion(root: ParentNode): Element | null {
  for (const h1 of root.querySelectorAll("h1")) {
    let node = h1.parentElement;
    while (node && !node.querySelector('a[href="/brand"]'))
      node = node.parentElement;
    if (node) return node;
  }
  return null;
}

const INLINE = new Set([
  "a",
  "strong",
  "em",
  "b",
  "i",
  "u",
  "span",
  "code",
  "small",
  "sub",
  "sup",
  "br",
]);

function raw(el: Element, attrNames: readonly Attr[] = ATTRS): RawNode {
  const attrs: Record<string, string> = {};
  for (const name of attrNames) {
    const value = el.getAttribute(name);
    if (value !== null) attrs[name] = value;
  }
  const children: RawNode[] = [];
  for (const child of el.childNodes) {
    let node: RawNode | null = null;
    if (child.nodeType === 3)
      node = { text: (child.nodeValue ?? "").replace(WS, " ") };
    else if (
      child.nodeType === 1 &&
      !SKIP.has((child as Element).tagName.toLowerCase())
    )
      node = raw(child as Element, attrNames);
    if (!node) continue;
    const last = children[children.length - 1];
    if ("text" in node && last && "text" in last) last.text += node.text;
    else children.push(node);
  }
  return { tag: el.tagName.toLowerCase(), attrs, children };
}

const isInline = (node: RawNode) => "text" in node || INLINE.has(node.tag);

function leaves(
  run: RawNode[],
  out: { text: string }[] = [],
): { text: string }[] {
  for (const node of run) {
    if ("text" in node) out.push(node);
    else if (INLINE.has(node.tag)) leaves(node.children, out);
  }
  return out;
}

function trimBlocks(node: RawNode): RawNode {
  if ("text" in node) return node;
  const children = node.children.map(trimBlocks);
  if (!INLINE.has(node.tag)) {
    let run: RawNode[] = [];
    const flush = () => {
      const texts = leaves(run);
      let spaceBefore = true;
      for (const leaf of texts) {
        if (spaceBefore) leaf.text = leaf.text.replace(/^ /, "");
        if (leaf.text) spaceBefore = leaf.text.endsWith(" ");
      }
      for (let i = texts.length - 1; i >= 0; i -= 1) {
        const leaf = texts[i]!;
        leaf.text = leaf.text.replace(/ $/, "");
        if (leaf.text) break;
      }
      run = [];
    };
    for (const child of children) {
      if (isInline(child)) run.push(child);
      else flush();
    }
    flush();
  }
  const prune = (list: RawNode[]): RawNode[] =>
    list
      .filter((c) => !("text" in c) || c.text !== "")
      .map((c) => ("text" in c ? c : { ...c, children: prune(c.children) }));
  return { ...node, children: prune(children) };
}

function canon(
  node: RawNode,
  attrNames: readonly Attr[] = ATTRS,
): CanonicalNode[] {
  if ("text" in node) return [{ text: node.text }];
  const children = node.children.flatMap((child) => canon(child, attrNames));
  if (GENERIC.has(node.tag)) {
    const marks: CanonicalNode[] = [];
    if (node.attrs.id !== undefined) marks.push({ anchor: node.attrs.id });
    if (node.attrs.lang !== undefined) marks.push({ lang: node.attrs.lang });
    return [...marks, ...children];
  }
  const out: CanonicalNode = { tag: node.tag, children };
  for (const name of attrNames)
    if (node.attrs[name] !== undefined) out[name] = node.attrs[name];
  return [out];
}

function mergeText(list: CanonicalNode[]): CanonicalNode[] {
  const out: CanonicalNode[] = [];
  for (const node of list) {
    if ("children" in node) node.children = mergeText(node.children);
    const last = out[out.length - 1];
    if ("text" in node && last && "text" in last) last.text += node.text;
    else out.push(node);
  }
  return out;
}

export function canonicalTree(
  region: Element,
  attrNames: readonly Attr[] = ATTRS,
): CanonicalNode[] {
  return mergeText(canon(trimBlocks(raw(region, attrNames)), attrNames));
}

export function canonicalLegalTree(root: ParentNode): CanonicalNode[] {
  const region = legalRegion(root);
  if (!region)
    throw new Error("no legal region (an h1 next to the /brand sidebar link)");
  return mergeText(canon(trimBlocks(raw(region))));
}

/** Removes the aria-current="page" mark our render adds to the active sidebar entry (the source has none), and fails on any other. */
export function withoutCurrentMarks(
  tree: CanonicalNode[],
  activeHref: string,
): CanonicalNode[] {
  let found = 0;
  const strip = (node: CanonicalNode): CanonicalNode => {
    if (!("children" in node)) return node;
    const { "aria-current": mark, ...rest } = node;
    if (mark === undefined)
      return { ...rest, children: node.children.map(strip) };
    if (node.tag !== "a" || node.href !== activeHref || mark !== "page")
      throw new Error(
        `unexpected aria-current="${mark}" on <${node.tag}> ${node.href ?? ""}`,
      );
    found += 1;
    return { ...rest, children: node.children.map(strip) };
  };
  const out = tree.map(strip);
  if (found !== 1)
    throw new Error(
      `expected aria-current="page" once, on ${activeHref}; found ${found}`,
    );
  return out;
}

/** Removes the lang="en" our region carries outside English (the source has none); it must lead the region, and fails on a lang anywhere else. */
export function withoutRegionLang(
  tree: CanonicalNode[],
  lang: string,
): CanonicalNode[] {
  const [first, ...rest] = tree;
  if (
    !first ||
    !("lang" in first) ||
    "children" in first ||
    first.lang !== lang
  )
    throw new Error(`expected the legal region to carry lang="${lang}"`);
  const check = (node: CanonicalNode) => {
    if ("lang" in node)
      throw new Error(`unexpected lang="${node.lang}" inside the legal region`);
    if ("children" in node) node.children.forEach(check);
  };
  rest.forEach(check);
  return rest;
}
