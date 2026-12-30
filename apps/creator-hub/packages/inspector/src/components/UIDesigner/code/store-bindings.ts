import { t } from '../../../lib/i18n';
import { isValidIdentifier } from '../../../lib/sdk/operations/validators';
import { store as reduxStore } from '../../../redux/store';
import { getPlatform } from '../../../redux/ui-designer';
import type { DeviceKind } from '../shared/safe-areas';
import { generateInteractionHelper, generatePlatformHelper } from './aggregator';
import {
  removeActionDecl,
  setActionBodyEdit,
  takesNothing,
  templateToBody,
  uiActionTypeEdit,
} from './actions';
import {
  addStateProperty,
  canEditStateType,
  findStateNodes,
  isValidDefault,
  removeStateProperty,
  setStatePropertyType,
  setStatePropertyValue,
} from './state-convention';
import {
  addPropsProperty,
  canUseProps,
  ensurePropsParamEdit,
  propTypeToTs,
  removePropsProperty,
  setPropsPropertyType,
} from './props-convention';
import {
  afterImports,
  type Edit,
  ensureReactEcsImport,
  raw,
  removeAttribute,
  setAttributeExpr,
  setAttributeSegments,
  segmentsFieldValue,
  setObjectFields,
  toBlockBody,
} from './emit-adapter';
import {
  addInteractionState,
  findInteractionForSpread,
  INTERACTION_HELPER,
  type InteractionAst,
  type InteractionStateKey,
  removeInteractionState,
  setInteractionActive,
  setInteractionFlat,
  setInteractionNested,
  soleSpreadArgument,
  unwrapInteractionEdits,
  wrapInInteractionEdits,
} from './interaction-convention';
import {
  addPlatformBranchEdits,
  branchElement,
  componentStatements,
  findPlatformConst,
  parsePlatformConditional,
  PLATFORM_HELPER,
  type PlatformVariantAst,
  unwrapPlatformEdits,
  wrapInPlatformEdits,
} from './platform-convention';
import { pbBackgroundPatchToErgoFields, pbToErgonomicText } from './ecs-shape';
import { boundTransformKeys, uiTransformPatchFields } from './transform-patch';
import { bindsName, declaresInside, exportsName, isModuleName, isNameTaken } from './identifiers';
import { relativeImport } from './imports';
import { findComponentFn, findComponentName, isLayerableProp } from './parse-adapter';
import { coalesceRequiredAttr } from './required-attrs';
import type { CodeUINode } from './types';
import {
  applySourceEdits,
  callbackVars,
  lastComments,
  readFromDisk,
  set,
  state,
  UI_INTERACTION,
  UI_PLATFORM,
  writeToDisk,
} from './store-core';
import { astNodeFor, findCodeNode, guardElementWrite } from './store-nodes';
import { guardImportName, widgetJsx } from './store-splices';

export function interactionTargetFor(entityId: number, attrName: string): InteractionAst | null {
  const node = findCodeNode(state.parsed?.root, entityId);
  if (!node?.interaction || !isLayerableProp(node.type, attrName)) return null;
  return interactionAstFor(entityId);
}

export function styleObjectFor(
  componentId: string | undefined,
): 'uiTransform' | 'uiBackground' | null {
  if (componentId === 'core::UiTransform') return 'uiTransform';
  if (componentId === 'core::UiBackground') return 'uiBackground';
  return null;
}

export async function writeStyleKey(
  entityId: number,
  opName: string,
  objectName: 'uiTransform' | 'uiBackground',
  fields: Record<string, unknown>,
): Promise<void> {
  const ast = astNodeFor(entityId) as Parameters<typeof setObjectFields>[0] | undefined;
  if (!ast || !guardElementWrite(entityId, opName)) return;
  const interaction = interactionAstFor(entityId);
  const edits = interaction
    ? setInteractionNested(interaction, 'base', objectName, fields)
    : setObjectFields(ast, objectName, fields);
  if (edits.length) await applySourceEdits(edits);
}

export async function writeTransformBinding(
  entityId: number,
  opName: string,
  pbKey: string,
  expr: string | undefined,
): Promise<void> {
  const node = findCodeNode(state.parsed?.root, entityId);
  const current = (node?.uiTransform as Record<string, unknown>) ?? {};
  const bound = boundTransformKeys(node?.bindings);
  if (expr === undefined) delete bound[pbKey];
  else bound[pbKey] = expr;
  const fields = uiTransformPatchFields(
    current,
    { [pbKey]: undefined, [`${pbKey}Unit`]: undefined },
    bound,
  );
  await writeStyleKey(entityId, opName, 'uiTransform', fields);
}

export async function writeBackgroundBinding(
  entityId: number,
  opName: string,
  path: string,
  expr: string | undefined,
): Promise<void> {
  const dot = path.indexOf('.');
  if (dot < 0) {
    await writeStyleKey(entityId, opName, 'uiBackground', {
      [path]: expr === undefined ? undefined : raw(expr),
    });
    return;
  }
  const group = path.slice(0, dot);
  const member = path.slice(dot + 1);
  const node = findCodeNode(state.parsed?.root, entityId);
  const bg = (node?.uiBackground as Record<string, unknown>) ?? {};
  const fields = bg.texture ? pbBackgroundPatchToErgoFields({ texture: bg.texture }) : {};
  const existing = fields[group];
  const obj =
    existing && typeof existing === 'object' && !Array.isArray(existing)
      ? { ...(existing as Record<string, unknown>) }
      : {};
  if (expr === undefined) delete obj[member];
  else obj[member] = raw(expr);
  await writeStyleKey(entityId, opName, 'uiBackground', { ...fields, [group]: obj });
}

export async function bindAttributeUnlocked(
  entityId: number,
  name: string,
  expr: string,
  componentId?: string,
): Promise<void> {
  const objectName = styleObjectFor(componentId);
  if (objectName === 'uiTransform') {
    await writeTransformBinding(entityId, 'bindAttribute', name, expr);
    return;
  }
  if (objectName) {
    await writeBackgroundBinding(entityId, 'bindAttribute', name, expr);
    return;
  }
  const ast = astNodeFor(entityId) as Parameters<typeof setAttributeExpr>[0] | undefined;
  if (!ast) return;
  const node = findCodeNode(state.parsed?.root, entityId);
  const boundExpr = node ? coalesceRequiredAttr(node.type, name, expr) : expr;
  const interaction = interactionTargetFor(entityId, name);
  if (interaction) {
    await applySourceEdits(setInteractionFlat(interaction, 'base', { [name]: raw(boundExpr) }));
    return;
  }
  await applySourceEdits(setAttributeExpr(ast, name, boundExpr));
}

export async function unbindAttributeUnlocked(
  entityId: number,
  name: string,
  componentId?: string,
): Promise<void> {
  const objectName = styleObjectFor(componentId);
  if (objectName === 'uiTransform') {
    await writeTransformBinding(entityId, 'unbindAttribute', name, undefined);
    return;
  }
  if (objectName) {
    await writeBackgroundBinding(entityId, 'unbindAttribute', name, undefined);
    return;
  }
  const ast = astNodeFor(entityId) as Parameters<typeof removeAttribute>[0] | undefined;
  if (!ast) return;
  const interaction = interactionTargetFor(entityId, name);
  if (interaction) {
    await applySourceEdits(setInteractionFlat(interaction, 'base', { [name]: undefined }));
    return;
  }
  await applySourceEdits(removeAttribute(ast, state.source, name));
}

export async function setMixedContentAttributeUnlocked(
  entityId: number,
  name: string,
  segments: { kind: string; value: string }[],
): Promise<void> {
  const ast = astNodeFor(entityId) as Parameters<typeof setAttributeSegments>[0] | undefined;
  if (!ast) return;
  const interaction = interactionTargetFor(entityId, name);
  if (interaction) {
    await applySourceEdits(
      setInteractionFlat(interaction, 'base', { [name]: segmentsFieldValue(segments) }),
    );
    return;
  }
  if (segments.length === 1 && segments[0].kind === 'binding') {
    const node = findCodeNode(state.parsed?.root, entityId);
    const expr = node
      ? coalesceRequiredAttr(node.type, name, segments[0].value)
      : segments[0].value;
    await applySourceEdits(setAttributeExpr(ast, name, expr));
    return;
  }
  await applySourceEdits(setAttributeSegments(ast, name, segments));
}

export async function ensureInteractionHelper(): Promise<void> {
  if (await readFromDisk(UI_INTERACTION)) return;
  await writeToDisk(UI_INTERACTION, generateInteractionHelper());
}

export function interactionAstFor(entityId: number): InteractionAst | null {
  const el = astNodeFor(entityId) as Parameters<typeof soleSpreadArgument>[0] | undefined;
  if (!el || !state.program) return null;
  const fn = findComponentFn(
    state.program as Parameters<typeof findComponentFn>[0],
    activeComponentName(),
  );
  return findInteractionForSpread(
    soleSpreadArgument(el),
    fn as Parameters<typeof findInteractionForSpread>[1],
  );
}

export function uniqueLocalName(base: string, source: string): string {
  const safe = isValidIdentifier(base) ? base : 'interactionStyles';
  let name = safe;
  for (let i = 1; new RegExp(`\\b${name}\\b`).test(source); i++) name = `${safe}${i}`;
  return name;
}

export async function addInteractionStatesUnlocked(entityId: number): Promise<void> {
  const node = findCodeNode(state.parsed?.root, entityId);
  if (!node || node.interaction) return;
  if (!guardElementWrite(entityId, 'addInteractionStates')) return;
  if (!state.program || !state.filename) return;
  const helperFrom = relativeImport(state.filename, UI_INTERACTION);
  if (!guardImportName(INTERACTION_HELPER, helperFrom)) return;

  await ensureInteractionHelper();

  const componentName = activeComponentName();
  const initialFn = findComponentFn(
    state.program as Parameters<typeof findComponentFn>[0],
    componentName,
  );
  if (!initialFn) return;
  const toBlock = toBlockBody(initialFn as Parameters<typeof toBlockBody>[0], state.source);
  if (toBlock.length) await applySourceEdits(toBlock);

  const el = astNodeFor(entityId) as Record<string, any> | undefined;
  const fn = findComponentFn(state.program as Parameters<typeof findComponentFn>[0], componentName);
  if (!el || !fn) return;

  await applySourceEdits(
    wrapInInteractionEdits({
      program: state.program as Parameters<typeof wrapInInteractionEdits>[0]['program'],
      fnNode: fn as Parameters<typeof wrapInInteractionEdits>[0]['fnNode'],
      el: el as Parameters<typeof wrapInInteractionEdits>[0]['el'],
      source: state.source,
      name: uniqueLocalName(
        `${node.type.charAt(0).toLowerCase()}${node.type.slice(1)}Styles`,
        state.source,
      ),
      importFrom: helperFrom,
      isLayerable: attrName => isLayerableProp(node.type, attrName),
    }),
  );
}

export async function removeInteractionStatesUnlocked(entityId: number): Promise<void> {
  const ast = interactionAstFor(entityId);
  const el = astNodeFor(entityId) as Parameters<typeof unwrapInteractionEdits>[1] | undefined;
  if (!ast || !el) return;
  const fn = findComponentFn(state.program as any, activeComponentName());
  const edits = unwrapInteractionEdits(ast, el, state.source, fn as any);
  if (edits.length) await applySourceEdits(edits);
}

export async function setInteractionFieldUnlocked(
  entityId: number,
  stateKey: InteractionStateKey,
  componentId: string,
  patch: Record<string, unknown>,
): Promise<void> {
  const ast = interactionAstFor(entityId);
  const node = findCodeNode(state.parsed?.root, entityId);
  if (!ast || !node) return;

  let edits: Edit[] = [];
  if (componentId === 'core::UiTransform') {
    const current = (node.interaction?.states[stateKey]?.uiTransform ?? {}) as Record<
      string,
      unknown
    >;
    const fields = uiTransformPatchFields(current, patch, boundTransformKeys(node.bindings));
    if (Object.keys(fields).length)
      edits = setInteractionNested(ast, stateKey, 'uiTransform', fields);
  } else if (componentId === 'core::UiBackground') {
    const fields = pbBackgroundPatchToErgoFields(patch);
    if (Object.keys(fields).length)
      edits = setInteractionNested(ast, stateKey, 'uiBackground', fields);
  } else if (
    componentId === 'core::UiText' ||
    componentId === 'core::UiInput' ||
    componentId === 'core::UiDropdown'
  ) {
    edits = setInteractionFlat(ast, stateKey, pbToErgonomicText(patch));
  }
  if (edits.length) await applySourceEdits(edits);
}

export async function addInteractionLayerUnlocked(
  entityId: number,
  stateKey: InteractionStateKey,
): Promise<void> {
  const ast = interactionAstFor(entityId);
  if (!ast) return;
  const edits = addInteractionState(ast, stateKey);
  if (edits.length) await applySourceEdits(edits);
}

export async function removeInteractionLayerUnlocked(
  entityId: number,
  stateKey: InteractionStateKey,
): Promise<void> {
  const ast = interactionAstFor(entityId);
  if (!ast) return;
  const edits = removeInteractionState(ast, stateKey);
  if (edits.length) await applySourceEdits(edits);
}

export async function setInteractionActiveBindingUnlocked(
  entityId: number,
  expr: string | undefined,
): Promise<void> {
  const ast = interactionAstFor(entityId);
  if (!ast) return;
  const edits = setInteractionActive(ast, expr);
  if (edits.length) await applySourceEdits(edits);
}

export async function ensurePlatformHelper(): Promise<void> {
  if (await readFromDisk(UI_PLATFORM)) return;
  await writeToDisk(UI_PLATFORM, generatePlatformHelper());
}

export function activePlatform(): DeviceKind {
  return getPlatform(reduxStore.getState() as never);
}

export function platformStatements(): Parameters<typeof findPlatformConst>[0] {
  if (!state.program) return [];
  const fn = findComponentFn(
    state.program as Parameters<typeof findComponentFn>[0],
    activeComponentName(),
  );
  return componentStatements(fn as Parameters<typeof componentStatements>[0]);
}

export function platformAstFor(entityId: number): PlatformVariantAst | null {
  const node = astNodeFor(entityId) as Parameters<typeof parsePlatformConditional>[0] | undefined;
  if (!node) return null;
  return parsePlatformConditional(node, platformStatements());
}

export function platformVariantOf(
  entityId: number,
): { variant: CodeUINode; branch?: CodeUINode } | null {
  const root = state.parsed?.root;
  if (!root) return null;
  const node = findCodeNode(root, entityId);
  if (node?.platformVariant) return { variant: node };
  if (!node?.platform) return null;
  const search = (n: CodeUINode): CodeUINode | null => {
    if (n.platformVariant && n.children.includes(node)) return n;
    for (const child of n.children) {
      const found = search(child);
      if (found) return found;
    }
    return null;
  };
  const variant = search(root);
  return variant ? { variant, branch: node } : null;
}

export function guardPlatformBranch(entityId: number, opName: string): boolean {
  if (!findCodeNode(state.parsed?.root, entityId)?.platform) return true;
  console.warn(`[code-mode] ${opName}: a platform branch can't be moved out of its variant`);
  return false;
}

export async function addPlatformVariantUnlocked(entityId: number): Promise<void> {
  const node = findCodeNode(state.parsed?.root, entityId);
  if (!node || node.platform || node.platformVariant) return;
  if (!state.program || !state.filename) return;
  const helperFrom = relativeImport(state.filename, UI_PLATFORM);
  if (!guardImportName(PLATFORM_HELPER, helperFrom) || !guardImportName('UiEntity')) return;

  await ensurePlatformHelper();

  const componentName = activeComponentName();
  const initialFn = findComponentFn(
    state.program as Parameters<typeof findComponentFn>[0],
    componentName,
  );
  if (!initialFn) return;
  const toBlock = toBlockBody(initialFn as Parameters<typeof toBlockBody>[0], state.source);
  if (toBlock.length) await applySourceEdits(toBlock);

  const el = astNodeFor(entityId) as Record<string, any> | undefined;
  const fn = findComponentFn(state.program as Parameters<typeof findComponentFn>[0], componentName);
  if (!el || !fn) return;
  const existing = findPlatformConst(platformStatements());

  await applySourceEdits([
    ...wrapInPlatformEdits({
      program: state.program as Parameters<typeof wrapInPlatformEdits>[0]['program'],
      fnNode: fn as Parameters<typeof wrapInPlatformEdits>[0]['fnNode'],
      el: el as Parameters<typeof wrapInPlatformEdits>[0]['el'],
      source: state.source,
      varName: existing?.name ?? uniqueLocalName('platform', state.source),
      declare: !existing,
      importFrom: helperFrom,
      seedJsx: widgetJsx('UiEntity'),
      braced: entityId !== (state.parsed?.root.entity as unknown as number),
    }),
    ...ensureReactEcsImport(state.program as any, 'UiEntity'),
  ]);
}

export async function addPlatformBranchUnlocked(
  entityId: number,
  platform: DeviceKind,
): Promise<void> {
  const variant = platformVariantOf(entityId)?.variant;
  if (!variant || !state.program || !guardImportName('UiEntity')) return;
  const ast = platformAstFor(variant.entity as unknown as number);
  if (!ast) return;
  const edits = addPlatformBranchEdits(ast, platform, widgetJsx('UiEntity'));
  if (!edits.length) return;
  await applySourceEdits([...edits, ...ensureReactEcsImport(state.program as any, 'UiEntity')]);
}

export async function removePlatformVariantUnlocked(
  entityId: number,
  keepDevice?: DeviceKind,
): Promise<void> {
  const found = platformVariantOf(entityId);
  if (!found) return;
  const ast = platformAstFor(found.variant.entity as unknown as number);
  if (!ast) return;
  const wanted: DeviceKind =
    keepDevice ??
    (found.branch ? (found.branch.platform === 'mobile' ? 'desktop' : 'mobile') : activePlatform());
  const keep = branchElement(ast[wanted])
    ? wanted
    : branchElement(ast.desktop)
      ? 'desktop'
      : 'mobile';
  const edits = unwrapPlatformEdits(ast, keep, state.source);
  if (edits.length) await applySourceEdits(edits);
}

/** Whether each device branch of a platform variant currently holds an element. */
export function platformBranchesWithContent(entityId: number): {
  desktop: boolean;
  mobile: boolean;
} {
  const found = platformVariantOf(entityId);
  if (!found) return { desktop: false, mobile: false };
  const ast = platformAstFor(found.variant.entity as unknown as number);
  if (!ast) return { desktop: false, mobile: false };
  return { desktop: !!branchElement(ast.desktop), mobile: !!branchElement(ast.mobile) };
}

/** The editor declares its variables in a `state` object of this file, typed `State`: refuse to add one where either name already means something else, and say why. */
function guardStateNames(what: string): boolean {
  if (!state.program) return false;
  if (findStateNodes(state.program as any).object) return true;
  const program = state.program as any;
  const component = findComponentFn(program, activeComponentName());
  // A name another function keeps to itself, such as the `{ state }` a handler takes, is no clash.
  const taken = ['state', 'State'].find(
    n => isModuleName(program, n) || exportsName(program, n) || declaresInside(component, n),
  );
  if (!taken) return true;
  set({
    error: t(
      "Can't add {what}: this file already uses the name {taken} for something else. Rename it in the code first.",
      { what, taken },
    ),
  });
  return false;
}

/** A variable's type goes in the interface of `state`: refuse to change the variables where the file has a type it can't follow, and say why. */
function guardStateType(type?: string): boolean {
  if (!state.program || canEditStateType(state.program as any, type)) return true;
  set({
    error: t(
      "Can't change the variables: the type of state doesn't allow it, and it is not an interface declared in this file. Change it in the code.",
    ),
  });
  return false;
}

export async function ensureStateScaffold(): Promise<void> {
  if (!state.program) return;
  if (findStateNodes(state.program as any).object) return;
  const at = afterImports(state.program as any);
  await applySourceEdits([
    { start: at, end: at, text: '\n\nexport interface State {}\nexport const state: State = {}' },
  ]);
}

export async function addBindVariableUnlocked(
  name: string,
  type: string,
  rawDefault?: string,
): Promise<boolean> {
  if (!guardStateNames(t('a variable')) || !guardStateType(type)) return false;
  await ensureStateScaffold();
  if (!state.program) return false;
  const edits = addStateProperty(state.program as any, name, type, rawDefault);
  if (edits.length) await applySourceEdits(edits);
  return edits.length > 0;
}

export async function setStateVariableValueUnlocked(
  name: string,
  type: string,
  rawDefault: string,
): Promise<void> {
  if (!state.program) return;
  if (!isValidDefault(type, rawDefault)) {
    set({
      error: t("Can't set {name} to {value}: type a hex color, such as #ff0000.", {
        name,
        value: rawDefault,
      }),
    });
    return;
  }
  const edits = setStatePropertyValue(state.program as any, name, type, rawDefault);
  if (edits.length) await applySourceEdits(edits);
}

export async function ensureUiActionScaffold(): Promise<void> {
  if (!state.program) return;
  const cn = activeComponentName();
  if (!cn) return;
  const edits: Edit[] = [];
  const propsEdit = ensurePropsParamEdit(state.program as any, state.source, cn);
  if (propsEdit) edits.push(propsEdit);
  const typeEdit = uiActionTypeEdit(state.program as any, cn);
  if (typeEdit) edits.push(typeEdit);
  if (edits.length) await applySourceEdits(edits);
}

/** `props` reaches a component's inputs, and an event call passes it on, only where the parameter has that name: refuse `what` in any other component and say why. */
function guardProps(what: string): boolean {
  const cn = activeComponentName();
  if (state.program && cn && canUseProps(state.program as any, cn)) return true;
  set({
    error: cn
      ? t(
          "Can't add {what}: the parameter of {cn} must be named props. Change it in the code first.",
          { what, cn },
        )
      : t("Can't add {what}: this file has no component to add it to.", { what }),
  });
  return false;
}

/** The handler an event's expression calls. */
const HANDLER_CALL = /=>\s*([A-Za-z_$][\w$]*)\(/;

/** Bind an event to a call that passes `state` and `props`, declaring the ones the file lacks. A handler that takes nothing is passed nothing. */
export async function bindEventUnlocked(
  entityId: number,
  name: string,
  expr: string,
): Promise<void> {
  const handler = HANDLER_CALL.exec(expr)?.[1];
  if (state.program && handler && takesNothing(state.program as any, handler)) {
    await bindAttributeUnlocked(entityId, name, `() => ${handler}()`);
    return;
  }
  if (!guardProps(t('an event'))) return;
  // A handler written by hand may use a `state` the file imports; only a missing one is declared here.
  if (!bindsName(state.program as any, 'state')) {
    if (!guardStateNames(t('an event'))) return;
    await ensureStateScaffold();
  }
  const cn = activeComponentName() as string;
  const propsEdit = ensurePropsParamEdit(state.program as any, state.source, cn);
  if (propsEdit) await applySourceEdits([propsEdit]);
  await bindAttributeUnlocked(entityId, name, expr);
}

export async function addBindActionUnlocked(name: string): Promise<boolean> {
  // The scaffold declares `state`, `UiAction` and the `props` parameter the action and its call use.
  if (!guardProps(t('an event')) || !guardStateNames(t('an event'))) return false;
  const program = state.program as any;
  if (
    uiActionTypeEdit(program, activeComponentName() as string) &&
    isNameTaken(program, 'UiAction')
  ) {
    set({
      error: t(
        "Can't add an event: this file already uses the name UiAction for something else. Rename it in the code first.",
      ),
    });
    return false;
  }
  await ensureStateScaffold();
  await ensureUiActionScaffold();
  if (!state.program) return false;
  const at = afterImports(state.program as any);
  await applySourceEdits([
    {
      start: at,
      end: at,
      text: `\n\n/** @ui-action */\nfunction ${name}({ state, props, value }: UiAction) {}`,
    },
  ]);
  return true;
}

export async function removeActionUnlocked(name: string): Promise<void> {
  if (!state.program) return;
  const edits = removeActionDecl(state.program as any, name, lastComments as any, state.source);
  if (edits.length) await applySourceEdits(edits);
}

export async function setActionBodyUnlocked(name: string, template: string): Promise<void> {
  if (!state.program) return;
  const code = templateToBody(template, callbackVars(state.bindingSurface.variables));
  const edits = setActionBodyEdit(state.program as any, name, code);
  if (edits.length) await applySourceEdits(edits);
}

export async function removeStateVariableUnlocked(name: string): Promise<void> {
  if (!state.program || !guardStateType()) return;
  const edits = removeStateProperty(state.program as any, name);
  if (edits.length) await applySourceEdits(edits);
}

export async function retypeStateVariableUnlocked(name: string, type: string): Promise<void> {
  if (!state.program || !guardStateType(type)) return;
  const edits = setStatePropertyType(state.program as any, name, type);
  if (edits.length) await applySourceEdits(edits);
}

/** The root the open file is, if it is one. */
export function activeRootName(): string | undefined {
  return state.roots.find(r => r.filename === state.filename)?.name;
}

/** The component the canvas shows: the open root, or in a UI file outside the roots the one the parser picked. */
export function activeComponentName(): string | undefined {
  return (
    activeRootName() ??
    (state.program
      ? findComponentName(state.program as Parameters<typeof findComponentName>[0])
      : undefined)
  );
}

export async function addBindPropUnlocked(name: string, type: string): Promise<void> {
  const cn = activeComponentName();
  if (!guardProps(t('an input')) || !cn) return;
  const edits = addPropsProperty(state.program as any, state.source, cn, name, propTypeToTs(type));
  if (edits.length) await applySourceEdits(edits);
  else {
    set({
      error: t(
        "Can't add an input: the type of {cn}'s props is not written in its parameter. Add it in the code.",
        { cn },
      ),
    });
  }
}

export async function removePropUnlocked(name: string): Promise<void> {
  const cn = activeComponentName();
  if (!state.program || !cn) return;
  const edits = removePropsProperty(state.program as any, cn, name);
  if (edits.length) await applySourceEdits(edits);
}

export async function retypePropUnlocked(name: string, type: string): Promise<void> {
  const cn = activeComponentName();
  if (!state.program || !cn) return;
  const edits = setPropsPropertyType(state.program as any, cn, name, propTypeToTs(type));
  if (edits.length) await applySourceEdits(edits);
}
