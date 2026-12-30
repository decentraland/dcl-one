import { parseHexColor } from '@dcl/asset-packs';

import type { Edit } from './emit-adapter';

interface AstNode {
  type: string;
  start: number;
  end: number;
  [k: string]: any;
}

export interface StateVar {
  name: string;
  type: string;
  value?: string | number | boolean;
}

export interface StateNodes {
  object?: AstNode;
  interfaceBody?: AstNode;
}

function declOf(stmt: AstNode): AstNode | undefined {
  return stmt.type === 'ExportNamedDeclaration' ? (stmt.declaration as AstNode) : stmt;
}

const COLOR_KEYS = ['r', 'g', 'b'];

function tsAnnotationToType(ann: AstNode | undefined): string | null {
  const t = ann?.type;
  if (t === 'TSNumberKeyword') return 'number';
  if (t === 'TSStringKeyword') return 'string';
  if (t === 'TSBooleanKeyword') return 'boolean';
  if (t === 'TSArrayType' && (ann?.elementType as AstNode)?.type === 'TSStringKeyword') {
    return 'string[]';
  }
  if (t === 'TSTypeLiteral') {
    const names = ((ann?.members ?? []) as AstNode[])
      .filter(m => m.type === 'TSPropertySignature' && m.key?.type === 'Identifier')
      .map(m => m.key.name as string);
    if (COLOR_KEYS.every(k => names.includes(k))) return 'Color4';
  }
  return null;
}

function inferType(init: AstNode | undefined): string {
  if (init?.type === 'Literal') {
    if (typeof init.value === 'number') return 'number';
    if (typeof init.value === 'boolean') return 'boolean';
  }
  if (init?.type === 'ArrayExpression') return 'string[]';
  if (init?.type === 'ObjectExpression') {
    const names = ((init.properties ?? []) as AstNode[])
      .filter(pr => pr.type === 'Property' && pr.key?.type === 'Identifier')
      .map(pr => pr.key.name as string);
    if (COLOR_KEYS.every(k => names.includes(k))) return 'Color4';
  }
  if (
    init?.type === 'UnaryExpression' &&
    (init.operator === '-' || init.operator === '+') &&
    (init.argument as AstNode | undefined)?.type === 'Literal' &&
    typeof (init.argument as AstNode).value === 'number'
  )
    return 'number';
  return 'string';
}

function evalLiteral(init: AstNode | undefined): string | number | boolean | undefined {
  if (!init) return undefined;
  if (init.type === 'Literal') {
    const v = init.value;
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return v;
  }
  if (init.type === 'UnaryExpression' && init.operator === '-') {
    const a = evalLiteral(init.argument as AstNode);
    if (typeof a === 'number') return -a;
  }
  return undefined;
}

/** The digits of a hex color such as `#ff0000`, `#f00` or `#ff000080`; undefined for any other text. */
function hexDigits(raw: string): string | undefined {
  const hex = raw.trim().replace(/^#/, '');
  if (/^[0-9a-f]{3}$/i.test(hex)) return hex.replace(/./g, '$&$&');
  return /^([0-9a-f]{6}|[0-9a-f]{8})$/i.test(hex) ? hex : undefined;
}

/** Whether a default the user typed can be written as a value of `type`. An empty one stands for the type's own default. */
export function isValidDefault(type: string, raw: string): boolean {
  return type !== 'Color4' || raw === '' || hexDigits(raw) !== undefined;
}

/** The color a hex text such as `#ff0000` names, as an object literal; anything else is the default color. */
function colorLiteral(raw: string, alpha: boolean): string {
  const { r, g, b, a } = parseHexColor(hexDigits(raw) ?? 'ffffff');
  const channels = Object.entries(alpha ? { r, g, b, a } : { r, g, b });
  return `{ ${channels.map(([key, n]) => `${key}: ${Number(n.toFixed(3))}`).join(', ')} }`;
}

/** A list the user typed, as a JSON array of strings or as texts between commas. */
function listLiteral(raw: string): string {
  let items: unknown;
  try {
    items = JSON.parse(raw);
  } catch {
    // Not JSON: texts between commas.
  }
  if (!Array.isArray(items) || !items.every(i => typeof i === 'string')) {
    items = raw
      .split(',')
      .map(i => i.trim())
      .filter(Boolean);
  }
  return `[${(items as string[]).map(i => JSON.stringify(i)).join(', ')}]`;
}

/** Format a user-entered default as the TS literal to splice into the state object, per the variable's type. */
export function literalForType(type: string, raw?: string): string {
  if (raw === undefined || raw === '') return STATE_DEFAULT[type] ?? "''";
  if (type === 'number') {
    const n = Number(raw);
    return Number.isFinite(n) ? String(n) : '0';
  }
  if (type === 'boolean') return raw === 'true' ? 'true' : 'false';
  if (type === 'Color4') return colorLiteral(raw, true);
  if (type === 'string[]') return listLiteral(raw);
  return JSON.stringify(raw);
}

function stateDeclaratorOf(program: AstNode): AstNode | undefined {
  let found: AstNode | undefined;
  for (const stmt of (program.body ?? []) as AstNode[]) {
    const decl = declOf(stmt);
    if (decl?.type !== 'VariableDeclaration') continue;
    for (const d of (decl.declarations ?? []) as AstNode[]) {
      if (d.id?.type === 'Identifier' && d.id.name === 'state') found = d;
    }
  }
  return found;
}

const annotationOf = (declarator: AstNode | undefined): AstNode | undefined =>
  declarator?.id?.typeAnnotation?.typeAnnotation;

/** The type of the module's `state`: its `State` where it is declared with that name, else whatever its value or annotation makes it. */
export function stateTypeText(program: AstNode): string {
  const declarator = stateDeclaratorOf(program);
  return declarator && annotationOf(declarator)?.typeName?.name !== 'State'
    ? 'typeof state'
    : 'State';
}

/** The type of the values of a type that takes any string key: `any`, `Record<string, V>` or `{ [key: string]: V }`. */
function openValueType(annotation: AstNode): AstNode | undefined {
  if (annotation.type === 'TSAnyKeyword') return annotation;
  if (annotation.type === 'TSTypeReference' && annotation.typeName?.name === 'Record') {
    const args = annotation.typeArguments ?? annotation.typeParameters;
    const [key, value] = (args?.params ?? []) as AstNode[];
    return key?.type === 'TSStringKeyword' ? value : undefined;
  }
  const members = (annotation.members ?? []) as AstNode[];
  const [index] = members;
  return members.length === 1 &&
    index.type === 'TSIndexSignature' &&
    index.parameters?.[0]?.typeAnnotation?.typeAnnotation?.type === 'TSStringKeyword'
    ? index.typeAnnotation?.typeAnnotation
    : undefined;
}

/** Whether the default value of a variable of type `type` fits `annotation`. A color is written with exactly `r`, `g`, `b` and `a`. */
function fitsAnnotation(annotation: AstNode, type: string): boolean {
  if (tsAnnotationToType(annotation) !== type) return false;
  if (type !== 'Color4') return true;
  const members = annotation.members as AstNode[];
  return members.length === 4 && members.some(m => m.key?.name === 'a');
}

/** Whether a variable, of type `type` when it is added or retyped, can change in `state` with its type following: there is no annotation, an interface of this file, or one that takes any key. */
export function canEditStateType(program: AstNode, type?: string): boolean {
  const annotation = annotationOf(stateDeclaratorOf(program));
  if (!annotation) return true;
  const value = openValueType(annotation);
  if (value) {
    return (
      !type ||
      value.type === 'TSAnyKeyword' ||
      value.type === 'TSUnknownKeyword' ||
      fitsAnnotation(value, type)
    );
  }
  const name = annotation.typeName?.name as string | undefined;
  return ((program.body ?? []) as AstNode[]).some(stmt => {
    const decl = declOf(stmt);
    return !!name && decl?.type === 'TSInterfaceDeclaration' && decl.id?.name === name;
  });
}

/** Locate the `state` const's object initializer and the interface body that types it: the one it is declared with, or `State` when it has no type of its own. */
export function findStateNodes(program: AstNode): StateNodes {
  const interfaceByName = new Map<string, AstNode>();

  for (const stmt of (program.body ?? []) as AstNode[]) {
    const decl = declOf(stmt);
    if (!decl) continue;
    if (decl.type === 'TSInterfaceDeclaration' && decl.id?.name) {
      interfaceByName.set(decl.id.name as string, decl.body as AstNode);
    }
  }

  const stateDeclarator = stateDeclaratorOf(program);
  if (!stateDeclarator) return {};
  const init = stateDeclarator.init as AstNode | undefined;
  const object = init && init.type === 'ObjectExpression' ? init : undefined;
  const annotation = annotationOf(stateDeclarator);
  const interfaceBody = interfaceByName.get(annotation ? annotation.typeName?.name : 'State');
  return { object, interfaceBody };
}

/** The members of the type of `state`, for reading: also through an alias, an intersection or `Readonly<…>`, where the editor can't change them. */
function stateMembers(program: AstNode): AstNode[] {
  const declared = new Map<string, AstNode>();
  for (const stmt of (program.body ?? []) as AstNode[]) {
    const decl = declOf(stmt);
    if (decl?.type === 'TSInterfaceDeclaration' || decl?.type === 'TSTypeAliasDeclaration') {
      declared.set(decl.id.name as string, decl);
    }
  }
  const seen = new Set<string>();
  const named = (name: string): AstNode[] => {
    const decl = declared.get(name);
    if (!decl || seen.has(name)) return [];
    seen.add(name);
    return decl.type === 'TSInterfaceDeclaration'
      ? (decl.body.body as AstNode[])
      : membersOf(decl.typeAnnotation);
  };
  const membersOf = (type: AstNode | undefined): AstNode[] => {
    if (type?.type === 'TSTypeLiteral') return type.members as AstNode[];
    if (type?.type === 'TSParenthesizedType') return membersOf(type.typeAnnotation);
    if (type?.type === 'TSIntersectionType') return (type.types as AstNode[]).flatMap(membersOf);
    const name = type?.typeName?.name as string | undefined;
    if (!name) return [];
    if (!declared.has(name) && ['Readonly', 'Partial', 'Required'].includes(name)) {
      return membersOf(type?.typeArguments?.params?.[0]);
    }
    return named(name);
  };
  const annotation = annotationOf(stateDeclaratorOf(program));
  return annotation ? membersOf(annotation) : named('State');
}

/** Read the bindable variables declared by the state convention, typed from the interface or inferred from the initializer. */
export function readStateVariables(program: AstNode): StateVar[] {
  const { object } = findStateNodes(program);
  if (!object) return [];

  const typeByName = new Map<string, string>();
  for (const m of stateMembers(program)) {
    if (m.type === 'TSPropertySignature' && m.key?.type === 'Identifier') {
      const t = tsAnnotationToType(m.typeAnnotation?.typeAnnotation as AstNode);
      if (t) typeByName.set(m.key.name as string, t);
    }
  }

  const vars: StateVar[] = [];
  for (const prop of (object.properties ?? []) as AstNode[]) {
    if (prop.type !== 'Property' || prop.computed) continue;
    const key = prop.key?.type === 'Identifier' ? prop.key.name : prop.key?.value;
    if (key == null) continue;
    const name = String(key);
    vars.push({
      name,
      type: typeByName.get(name) ?? inferType(prop.value as AstNode),
      value: evalLiteral(prop.value as AstNode),
    });
  }
  return vars;
}

const STATE_DEFAULT: Record<string, string> = {
  number: '0',
  string: "''",
  boolean: 'false',
  Color4: '{ r: 1, g: 1, b: 1, a: 1 }',
  'string[]': '[]',
};

const TYPE_ANNOTATION: Record<string, string> = {
  Color4: '{ r: number; g: number; b: number; a: number }',
};

const annotationFor = (type: string): string => TYPE_ANNOTATION[type] ?? type;

/** Produce the edits that add `name` to the `state` object (and its typing interface); [] when no `state` object exists. */
export function addStateProperty(
  program: AstNode,
  name: string,
  type: string,
  rawDefault?: string,
): Edit[] {
  const { object, interfaceBody } = findStateNodes(program);
  if (!object) return [];
  const value = literalForType(type, rawDefault);
  const edits: Edit[] = [];

  const props = (object.properties ?? []) as AstNode[];
  if (props.length > 0) {
    const last = props[props.length - 1];
    edits.push({ start: last.end, end: last.end, text: `,\n  ${name}: ${value}` });
  } else {
    edits.push({ start: object.start + 1, end: object.end - 1, text: `\n  ${name}: ${value},\n` });
  }

  if (interfaceBody) {
    const members = (interfaceBody.body ?? []) as AstNode[];
    if (members.length > 0) {
      const last = members[members.length - 1];
      edits.push({ start: last.end, end: last.end, text: `\n  ${name}: ${annotationFor(type)}` });
    } else {
      edits.push({
        start: interfaceBody.start + 1,
        end: interfaceBody.end - 1,
        text: `\n  ${name}: ${annotationFor(type)}\n`,
      });
    }
  }

  return edits;
}

function keyNameOf(prop: AstNode): string | null {
  const key = prop.key?.type === 'Identifier' ? prop.key.name : prop.key?.value;
  return key == null ? null : String(key);
}

interface PropertyLocation {
  object?: AstNode;
  props: AstNode[];
  prop?: AstNode;
  propIndex: number;
  interfaceBody?: AstNode;
  members: AstNode[];
  member?: AstNode;
  memberIndex: number;
}

function locateProperty(program: AstNode, name: string): PropertyLocation {
  const { object, interfaceBody } = findStateNodes(program);
  const props = (object?.properties ?? []) as AstNode[];
  const propIndex = props.findIndex(
    p => p.type === 'Property' && !p.computed && keyNameOf(p) === name,
  );
  const members = (interfaceBody?.body ?? []) as AstNode[];
  const memberIndex = members.findIndex(
    m => m.type === 'TSPropertySignature' && m.key?.type === 'Identifier' && m.key.name === name,
  );
  return {
    object,
    props,
    prop: propIndex >= 0 ? props[propIndex] : undefined,
    propIndex,
    interfaceBody,
    members,
    member: memberIndex >= 0 ? members[memberIndex] : undefined,
    memberIndex,
  };
}

function spanRemovingElement(list: AstNode[], i: number, container: AstNode): Edit {
  const el = list[i];
  if (list.length === 1) return { start: container.start + 1, end: container.end - 1, text: '' };
  if (i > 0) return { start: list[i - 1].end, end: el.end, text: '' };
  return { start: el.start, end: list[i + 1].start, text: '' };
}

/** Remove a state variable: delete its object property and, when typed, its interface member; [] when not found. */
export function removeStateProperty(program: AstNode, name: string): Edit[] {
  const loc = locateProperty(program, name);
  const edits: Edit[] = [];
  if (loc.prop && loc.object) edits.push(spanRemovingElement(loc.props, loc.propIndex, loc.object));
  if (loc.member && loc.interfaceBody)
    edits.push(spanRemovingElement(loc.members, loc.memberIndex, loc.interfaceBody));
  return edits;
}

/** Change a state variable's type: rewrite its interface member's annotation and reset its initializer to the new type's default; [] when not found. */
export function setStatePropertyType(program: AstNode, name: string, newType: string): Edit[] {
  const loc = locateProperty(program, name);
  if (!loc.prop) return [];
  const edits: Edit[] = [];
  const value = STATE_DEFAULT[newType] ?? "''";
  edits.push({ start: loc.prop.value.start, end: loc.prop.value.end, text: value });
  const ann = loc.member?.typeAnnotation?.typeAnnotation as AstNode | undefined;
  if (ann) edits.push({ start: ann.start, end: ann.end, text: annotationFor(newType) });
  return edits;
}

/** Whether a color can be written with an `a`: its type says so, or its current value where the type is missing or not spelled out. */
function takesAlpha(annotation: AstNode | undefined, value: AstNode): boolean {
  if (annotation?.type === 'TSAnyKeyword' || annotation?.type === 'TSUnknownKeyword') return true;
  if (annotation?.type === 'TSTypeLiteral') {
    return (annotation.members as AstNode[]).some(
      m => m.type === 'TSIndexSignature' || keyNameOf(m) === 'a',
    );
  }
  return (
    value.type !== 'ObjectExpression' ||
    (value.properties as AstNode[]).some(p => p.type !== 'Property' || keyNameOf(p) === 'a')
  );
}

/** Set a state variable's default value: replace its object initializer with `rawDefault` formatted per `type`; [] when not found. */
export function setStatePropertyValue(
  program: AstNode,
  name: string,
  type: string,
  rawDefault: string,
): Edit[] {
  const loc = locateProperty(program, name);
  if (!loc.prop) return [];
  const value = loc.prop.value as AstNode;
  const stateType = annotationOf(stateDeclaratorOf(program));
  const member = stateMembers(program).find(
    m => m.type === 'TSPropertySignature' && keyNameOf(m) === name,
  );
  const annotation = (member?.typeAnnotation?.typeAnnotation ??
    (stateType && openValueType(stateType))) as AstNode | undefined;
  const text =
    type === 'Color4' && !takesAlpha(annotation, value)
      ? colorLiteral(rawDefault, false)
      : literalForType(type, rawDefault);
  return [{ start: value.start, end: value.end, text }];
}
