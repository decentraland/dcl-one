import type { Node } from "oxc-parser";
import { describe, expect, it } from "vitest";
import {
  ParseError,
  calledMethod,
  codeWithoutComments,
  declarationOf,
  forEachChild,
  lineAt,
  memberName,
  parseProgram,
  parseSource,
  propertyName,
  stringValue,
  textOf,
} from "./syntax-tree.mts";

function nodesOf(text: string, file = "fixture.ts"): Node[] {
  const out: Node[] = [];
  const visit = (node: Node): void => {
    out.push(node);
    forEachChild(node, visit);
  };
  visit(parseProgram(file, text));
  return out;
}

function firstOf<T extends Node["type"]>(text: string, type: T): Extract<Node, { type: T }> {
  const node = nodesOf(text).find((n) => n.type === type);
  if (!node) throw new Error(`no ${type} in ${text}`);
  return node as Extract<Node, { type: T }>;
}

describe("parsing", () => {
  it("picks the dialect from the extension", () => {
    expect(nodesOf("const a = <div />;", "fixture.tsx").some((n) => n.type === "JSXElement")).toBe(true);
    expect(nodesOf("const a = <T>b;", "fixture.ts").some((n) => n.type === "TSTypeAssertion")).toBe(true);
  });

  it("names the file and the line of a syntax error", () => {
    const broken = "const a = 1;\nconst b = 2;\nconst = 3;\nconst d = 4;\n";
    expect(() => parseProgram("src/broken.ts", broken)).toThrow(ParseError);
    expect(() => parseProgram("src/broken.ts", broken)).toThrow(/^src\/broken\.ts:3: \S/);
    expect(() => parseSource("src/broken.ts", "const a = <div />;")).toThrow(/^src\/broken\.ts:1: \S/);
  });
});

// Offsets count UTF-16 units. The first line holds text that is longer in UTF-8 bytes than in UTF-16 units (two,
// three and four bytes a character) and the lines after it are short, so an offset counted in bytes would land in
// another node, in another line, or past the end.
describe("offsets after text that is not ASCII", () => {
  const comment = "/* \u00e9\u4e2d\u{1F600} */";
  const first = `const caf\u00e9 = '\u00e9\u00e8 \u4e2d\u6587 \u{1F600}\u{1F680}'; ${comment} const after = call("\u{1F600}");`;
  const valid = `${first}\na;\nb;\nc;\n`;

  it("gives the text of a node", () => {
    const declarators = nodesOf(valid).filter((n) => n.type === "VariableDeclarator");
    expect(declarators.map((n) => textOf(valid, n))).toEqual([
      "caf\u00e9 = '\u00e9\u00e8 \u4e2d\u6587 \u{1F600}\u{1F680}'",
      `after = call("\u{1F600}")`,
    ]);
    expect(textOf(valid, firstOf(valid, "CallExpression"))).toBe(`call("\u{1F600}")`);
  });

  it("gives the line of a node", () => {
    const statements = nodesOf(valid).filter((n) => n.type === "ExpressionStatement");
    expect(statements.map((n) => [textOf(valid, n), lineAt(valid, n.start)])).toEqual([["a;", 2], ["b;", 3], ["c;", 4]]);
  });

  it("gives the span of a comment", () => {
    const { comments } = parseSource("fixture.ts", valid);
    expect(comments.map((c) => valid.slice(c.start, c.end))).toEqual([comment]);
    expect(codeWithoutComments(valid, comments)).toBe(valid.replace(comment, " "));
  });

  it("gives the line of a parse error", () => {
    expect(() => parseProgram("src/wide.ts", `${valid}const = 3;\nd;\ne;\n`)).toThrow(/^src\/wide\.ts:5: \S/);
  });
});

describe("lineAt", () => {
  it("counts LF, CRLF, a lone CR and the two Unicode line separators once each", () => {
    const text = "a\nb\r\nc\rd e f";
    const lines = [...text].map((_, offset) => lineAt(text, offset));
    //             a  \n b  \r \n c  \r d  LS e  PS f
    expect(lines).toEqual([1, 1, 2, 2, 2, 3, 3, 4, 4, 5, 5, 6]);
  });

  it("gives the line a node starts on", () => {
    const text = "const a = 1;\r\n\r\n/* two\n   lines */ const b = `x\ny`;\nconst c = 3;\n";
    const lineOf = (name: string) =>
      lineAt(text, nodesOf(text).find((n) => n.type === "VariableDeclarator" && textOf(text, n).startsWith(name))!.start);
    expect([lineOf("a"), lineOf("b"), lineOf("c")]).toEqual([1, 4, 6]);
  });
});

describe("codeWithoutComments", () => {
  const strip = (text: string) => codeWithoutComments(text, parseSource("fixture.ts", text).comments);

  it("replaces each comment with one space", () => {
    expect(strip("a(); // tail\n/* block */b(); /** doc\n * more */\nc();")).toBe("a();  \n b();  \nc();");
  });

  it("keeps comment markers that are inside a string, a template or a regular expression", () => {
    const code = [
      `const a = "// not a comment";`,
      `const b = '/* nor this */';`,
      "const c = `x // y /* z */ ${d} w`;",
      `const e = /\\/\\*/;`,
      `const f = "http://host/*";`,
    ];
    expect(strip(code.join("\n"))).toBe(code.join("\n"));
    expect(strip(`${code[0]} // real\n${code[1]} /* real */\n${code[2]}`)).toBe(`${code[0]}  \n${code[1]}  \n${code[2]}`);
  });

  it("removes a comment inside a template substitution and keeps the template", () => {
    expect(strip("const c = `x // y ${/* inner */ d} /* z */`;")).toBe("const c = `x // y ${  d} /* z */`;");
  });
});

describe("forEachChild", () => {
  it("reaches type annotations, type arguments and casts", () => {
    const text = "const x: Wrap<Inner> = (y as Cast)!; function f<T extends Bound>(p: Param): Result { return p satisfies T; }";
    const types = new Set(nodesOf(text).map((n) => n.type));
    for (const type of ["TSTypeAnnotation", "TSTypeReference", "TSAsExpression", "TSNonNullExpression", "TSSatisfiesExpression"]) {
      expect(types, type).toContain(type);
    }
    const names = nodesOf(text).flatMap((n) => (n.type === "Identifier" ? [n.name] : []));
    for (const name of ["Wrap", "Inner", "Cast", "Bound", "Param", "Result"]) expect(names, name).toContain(name);
  });

  it("reaches the calls and the arguments of an optional chain", () => {
    const text = "a?.b?.(c)?.d.e(f);";
    const nodes = nodesOf(text);
    expect(nodes.filter((n) => n.type === "ChainExpression")).toHaveLength(1);
    expect(nodes.flatMap((n) => (n.type === "CallExpression" ? [textOf(text, n)] : []))).toEqual(["a?.b?.(c)?.d.e(f)", "a?.b?.(c)"]);
    expect(nodes.flatMap((n) => (n.type === "Identifier" ? [n.name] : []))).toEqual(["a", "b", "c", "d", "e", "f"]);
  });

  it("visits field by field: every quasi of a template before its first expression", () => {
    const text = "`a${b}c${d}e`;";
    const children: string[] = [];
    forEachChild(firstOf(text, "TemplateLiteral"), (child) =>
      children.push(child.type === "TemplateElement" ? child.value.raw : textOf(text, child)),
    );
    expect(children).toEqual(["a", "c", "e", "b", "d"]);
  });

  it("throws for a node type with no known fields", () => {
    const unknown = { type: "TSFutureNode", start: 0, end: 0 } as unknown as Node;
    expect(() => forEachChild(unknown, () => {})).toThrow(/TSFutureNode/);
  });
});

describe("names and values", () => {
  it("propertyName reads an identifier or a string-literal key and nothing else", () => {
    const text = `({ plain: 1, "quoted-key": 2, 'single': 3, [computed]: 4, ["computed-string"]: 5, 6: 7, shorthand, method() {} });`;
    expect(firstOf(text, "ObjectExpression").properties.map((p) => (p.type === "Property" ? propertyName(p) : "spread"))).toEqual([
      "plain",
      "quoted-key",
      "single",
      null,
      null,
      null,
      "shorthand",
      "method",
    ]);
    const type = `type T = { plain: string; "quoted-key"?: number; [index: string]: unknown };`;
    expect(
      firstOf(type, "TSTypeLiteral").members.map((m) => (m.type === "TSPropertySignature" ? propertyName(m) : m.type)),
    ).toEqual(["plain", "quoted-key", "TSIndexSignature"]);
  });

  it("stringValue reads a string literal and a template with no substitution", () => {
    const value = (text: string) => stringValue(firstOf(`f(${text});`, "CallExpression").arguments[0]!);
    expect([value(`"a"`), value(`'b'`), value("`c`"), value("``")]).toEqual(["a", "b", "c", ""]);
    expect([value("`c${d}`"), value("1"), value("null"), value("name"), value(`"a" + "b"`)]).toEqual([null, null, null, null, null]);
  });

  it("memberName and calledMethod read a plain .name only", () => {
    const called = (text: string) => calledMethod(firstOf(text, "CallExpression"));
    expect([called("a.b();"), called("a?.b();"), called("a.b.c(d);")]).toEqual(["b", "b", "c"]);
    expect([called("f();"), called(`a["b"]();`), called("a[b]();"), called("(a.b)();")]).toEqual([null, null, null, null]);
    expect(called("class A { #p() {} q() { this.#p(); } }")).toBeNull();
    expect(memberName(firstOf("a.success;", "MemberExpression"))).toBe("success");
    expect(memberName(firstOf("a.success;", "Identifier"))).toBeNull();
  });

  it("declarationOf gives the declaration of an export statement and any other statement as it is", () => {
    const text = [
      "export const a = 1;",
      "const b = 2;",
      "export type T = string;",
      "type U = number;",
      "export { a as z };",
      "export default b;",
      "run();",
    ].join("\n");
    expect(parseProgram("fixture.ts", text).body.map((s) => declarationOf(s)?.type ?? null)).toEqual([
      "VariableDeclaration",
      "VariableDeclaration",
      "TSTypeAliasDeclaration",
      "TSTypeAliasDeclaration",
      null,
      "ExportDefaultDeclaration",
      "ExpressionStatement",
    ]);
  });
});
