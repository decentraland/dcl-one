// Finds the texts of the editor's UI in its source: the ones to translate, and the ones someone
// forgot to pass through `t()`. The Creator Hub's translate command and
// `src/lib/i18n/locales.spec.ts` use it.
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

import { parse } from '@babel/parser';

export type Place = { file: string; line: number };
/** A text of the UI: where it shows, and whether `t()` fills it as an ICU message. */
export type UiText = { places: Place[]; formatted: boolean };
export type Literal = Place & { text: string; kind: string; start: number; end: number };

type Node = { type: string; start: number; end: number; [key: string]: any };

const SRC = join(import.meta.dirname, '../src');

/** Files without UI texts: logs and descriptions for the AI assistant, the host's side, samples. */
const NOT_UI =
  /^(components\/(EditorTools\/TerrainPanel\/pictures|EntityInspector\/ScriptInspector\/templates|UIDesigner\/(MobileHud\/mobile-hud-emit|code\/aggregator))|lib\/(recorder|babylon|data-layer\/(host|proto|client\/feeded-local-fs)|renderer\/(conformance|bevy\/scene-observer)|rpc|sdk\/(test-local-scene|crdt-logger)|logic\/preferences\/io|tools\/manifest|renderer\/bevy\/build-reload-bridge))|MarkdownRenderer\/elements|test-utils|\.(spec|test|testing|d)\.tsx?$|(^|\/)(tests?|__mocks__)\//;

/** Attributes and properties whose value a person reads. */
const TEXT_NAMES =
  /^(label|title|placeholder|tooltip|text|description|alt|aria-label|aria-description|aria-roledescription|aria-valuetext|ariaLabel|error|message|header|hint|note|info|confirmLabel|cancelLabel|subtitle|caption|emptyMessage|helperText|errorMessage|line|what|empty|meta|notice|unsetText|(left|right|add|remove|addChild|content|size)Label)$/;

/** In these files the property `text` holds the code of a scene's UI. */
const CODE_TEXT = /^components\/UIDesigner\/code\//;

/** Functions that show the text they are given. */
const TEXT_CALLS =
  /^(pushNotification|setError|setInvalidDrop|setSceneInfoError|(.*\.)?notifyError|revertAndWarn|showBoundsWarning|infoTooltip|useImagePicker|createOption|LevelFormatError)$/;

/** A text of several words that starts with a capital: a sentence or a title, wherever it is. */
const SENTENCE = /^["“(]?\p{Lu}[\p{L}'’]*[,:]? ["“(]?[\p{L}\d$]/u;

/** One capitalised word, a label in the places `visit` looks for one: tables, results, defaults. */
const LABEL = /^\p{Lu}\p{Ll}+[…:]?$/u;

/** In these files a capitalised word is a type, an event key, a component or a file. */
const CODE_WORDS =
  /^(components\/UIDesigner\/(code\/|shared\/(align-presets|tree-model))|components\/ui\/Dropdown\/|components\/ImportAsset\/compression|hooks\/useScanAssets|lib\/logic\/project-files|lib\/renderer\/bevy\/(engine-scene-state|forward-edits|input-focus-bridge|preview-bridge))/;

/** The terrain, blocks and levels tools show the message of an error they throw. */
const SHOWN_ERRORS = /^lib\/(tools\/(blocks|terrain)|sdk\/levels)\//;

/** Two words in a row: a text built from pieces, such as `${count} of them keep their changes`. */
const WORDS = /(^|[\s}])\p{L}{2,} \p{L}{2,}/u;

const TRANSLATORS = new Set(['t', 'tRich', 'msg']);

/** Written the same in every language: units, formats, names of products and keys. */
const SAME_IN_EVERY_LANGUAGE =
  /^(Babylon\.js|Bevy|px|ms|sec|fps|FPS|MB|KB|GB|deg|LAND|NAME|MANA|SDK|URL|ID|GLB|GLTF|PNG|JPEG|JPG|HEX|RGB|RGBA|Hex|Alt|Ctrl|Shift|Esc|Tab|Cmd|Del|UI|2D|3D|PUT|DEL|APP|OK|https?:\/\/\S+|0x\S*|[\w-]+\.(tsx?|json|glb|png|composite)|[\w.-]+@[\w.-]+)$/;

export function sourceFiles(dir = SRC): string[] {
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter(entry => entry.isFile() && /\.tsx?$/.test(entry.name))
    .map(entry => join(entry.parentPath, entry.name))
    .filter(file => !NOT_UI.test(relative(SRC, file)))
    .sort();
}

const isText = (text: string) =>
  /\p{L}{2}/u.test(text.replace(/\$\{[^}]*\}/g, '')) && !SAME_IN_EVERY_LANGUAGE.test(text.trim());

/** The value of a string written as a literal, also when it is split with `+`. */
function literalText(node: Node | undefined): string | null {
  if (node?.type === 'StringLiteral') return node.value;
  if (node?.type === 'TemplateLiteral' && node.expressions.length === 0) {
    return node.quasis[0].value.cooked;
  }
  if (node?.type === 'BinaryExpression' && node.operator === '+') {
    const [left, right] = [literalText(node.left), literalText(node.right)];
    return left === null || right === null ? null : left + right;
  }
  return null;
}

/** The strings a value can be: both sides of a condition, the fallback after `??`. */
function* strings(node: Node | null | undefined): Generator<Node> {
  switch (node?.type) {
    case 'StringLiteral':
    case 'TemplateLiteral':
    case 'JSXText':
      yield node;
      break;
    case 'BinaryExpression':
      if (node.operator === '+') yield* literalText(node) === null ? both(node) : [node];
      break;
    case 'ConditionalExpression':
      yield* strings(node.consequent);
      yield* strings(node.alternate);
      break;
    case 'LogicalExpression':
      if (node.operator !== '&&') yield* strings(node.left);
      yield* strings(node.right);
      break;
    case 'JSXExpressionContainer':
    case 'TSAsExpression':
    case 'TSNonNullExpression':
    case 'ParenthesizedExpression':
      yield* strings(node.expression);
      break;
  }
}

function* both(node: Node) {
  yield* strings(node.left);
  yield* strings(node.right);
}

export function parseSource(source: string, file: string): Node {
  const plugins: any[] = ['typescript', 'decorators'];
  if (file.endsWith('.tsx')) plugins.push('jsx');
  return parse(source, { sourceType: 'module', plugins }).program as unknown as Node;
}

/** The texts one file translates, and the ones it shows without translating. */
export function scan(source: string, file: string) {
  const lines = source.split('\n');
  // `// untranslated: <why>` on the line of a text, or on the one before, leaves it out.
  const leftOut = (line: number) =>
    [lines[line - 2], lines[line - 1]].some(code => code?.includes('untranslated:'));
  const translated: (Place & { text: string; formatted: boolean })[] = [];
  const missed: Literal[] = [];

  const miss = (kind: string, value: Node | null | undefined) => {
    for (const node of strings(value)) {
      const text =
        node.type === 'JSXText'
          ? node.value.replace(/\s+/g, ' ').trim()
          : (literalText(node) ?? source.slice(node.start + 1, node.end - 1));
      const known = missed.some(({ start }) => start === node.start);
      if (isText(text) && !known && !leftOut(node.loc.start.line)) {
        missed.push({
          file,
          line: node.loc.start.line,
          text,
          kind,
          start: node.start,
          end: node.end,
        });
      }
    }
  };

  // The code of a scene's UI, the engine's names of components, keys: words that are no labels.
  const missLabel = (value: Node | null | undefined) => {
    if (CODE_WORDS.test(file)) return;
    for (const node of strings(value)) if (LABEL.test(literalText(node) ?? '')) miss('label', node);
  };

  const isTranslated = (node: Node): boolean =>
    node.type === 'CallExpression' && TRANSLATORS.has(node.callee.name);

  // An error is not shown everywhere, so its plain texts are not reported. Its translated ones are.
  const visitTranslators = (node: Node) => {
    const missedBefore = missed.length;
    visit(node);
    missed.length = missedBefore;
  };

  const visit = (node: Node) => {
    if (node.type.startsWith('TS') && !/^TS(As|NonNull|Satisfies)/.test(node.type)) return;

    // Errors and logs are for developers, except the errors in `TEXT_CALLS`.
    if (node.type === 'CallExpression' || node.type === 'NewExpression') {
      const name = source.slice(node.callee.start, node.callee.end);
      if (TRANSLATORS.has(name)) {
        const text = literalText(node.arguments[0]);
        if (text !== null) {
          const formatted = node.arguments.length > 1;
          translated.push({ file, line: node.loc.start.line, text, formatted });
        }
        node.arguments.slice(1).forEach(visit);
        return;
      } else if (TEXT_CALLS.test(name)) {
        // The first argument of a notification is its kind.
        const texts = name === 'pushNotification' ? node.arguments.slice(1) : node.arguments;
        texts.forEach((argument: Node) => miss(`call:${name}`, argument));
      } else if (name.endsWith('Error') && SHOWN_ERRORS.test(file)) {
        miss('error', node.arguments[0]);
        node.arguments.forEach(visitTranslators);
        return;
      } else if (/^console\.|Error$/.test(name)) {
        node.arguments.forEach(visitTranslators);
        return;
      }
    } else if (node.type === 'JSXElement' || node.type === 'JSXFragment') {
      node.children.forEach((child: Node) => miss('jsx', child));
    } else if (node.type === 'JSXAttribute') {
      if (TEXT_NAMES.test(node.name.name)) miss(`attribute:${node.name.name}`, node.value);
      if (/[cC]lassName$/.test(node.name.name)) return;
    } else if (node.type === 'ObjectProperty' && !node.computed) {
      const name = node.key.name ?? node.key.value;
      if (name === 'text' && CODE_TEXT.test(file)) return;
      if (TEXT_NAMES.test(name)) miss(`property:${name}`, node.value);
      if (/^(id|kind)$/.test(name) && literalText(node.value) !== null) return;
      // Names are data: of an entity, a file, an animation. A button has one too.
      if (name === 'className' || (name === 'name' && literalText(node.value) !== null)) return;
      if (name !== 'id' && name !== 'type') missLabel(node.value);
    } else if (node.type === 'ObjectProperty' && node.key.type === 'MemberExpression') {
      // `{ [ActionType.PLAY_SOUND]: 'Play Sound' }`
      if (/^\p{Lu}/u.test(literalText(node.value) ?? '')) miss('property:enum', node.value);
    } else if (node.type === 'ObjectExpression') {
      const property = (key: string) => node.properties.find((it: Node) => it.key?.name === key);
      if (property('onClick')) miss('button', property('name')?.value);
    } else if (node.type === 'ArrayExpression') {
      node.elements.forEach(missLabel);
    } else if (node.type === 'ReturnStatement') {
      missLabel(node.argument);
    } else if (node.type === 'VariableDeclarator') {
      missLabel(node.init);
    } else if (node.type === 'ArrowFunctionExpression') {
      missLabel(node.body);
    } else if (node.type === 'LogicalExpression' && node.operator !== '&&') {
      missLabel(node);
    } else if (node.type === 'AssignmentPattern' && TEXT_NAMES.test(node.left.name)) {
      miss(`default:${node.left.name}`, node.right);
    } else if (node.type === 'BinaryExpression' && node.operator !== '+') {
      return;
    } else if (
      node.type === 'BinaryExpression' &&
      isTranslated(node.left) &&
      isText(literalText(node.right) ?? '')
    ) {
      // A sentence split over two texts can't be translated.
      miss('split', node.right);
    } else if (node.type === 'StringLiteral' || node.type === 'TemplateLiteral') {
      const text = literalText(node) ?? source.slice(node.start + 1, node.end - 1);
      if (SENTENCE.test(text)) miss('sentence', node);
      else if (
        node.type === 'TemplateLiteral' &&
        node.expressions.length &&
        WORDS.test(text.replace(/\$\{[^}]*\}/g, '}'))
      )
        miss('template', node);
    }

    for (const [key, child] of Object.entries(node)) {
      if (key === 'loc' || key.endsWith('Comments')) continue;
      if (Array.isArray(child)) child.forEach(item => item?.type && visit(item));
      else if (child && typeof child === 'object' && typeof child.type === 'string') visit(child);
    }
  };

  visit(parseSource(source, file));
  return { translated, missed };
}

/** Every English text of the UI with the places that show it, and the texts missing a `t()`. */
export function uiTexts() {
  const texts = new Map<string, UiText>();
  const missed: Literal[] = [];
  for (const path of sourceFiles()) {
    const file = relative(SRC, path);
    const found = scan(readFileSync(path, 'utf8'), file);
    for (const { text, formatted, ...place } of found.translated) {
      const known = texts.get(text) ?? { places: [], formatted: false };
      known.places.push(place);
      known.formatted ||= formatted;
      texts.set(text, known);
    }
    missed.push(...found.missed);
  }
  return { texts, missed };
}
