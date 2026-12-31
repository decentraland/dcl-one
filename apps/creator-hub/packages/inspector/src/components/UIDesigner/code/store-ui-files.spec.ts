import { parseSync } from 'oxc-parser';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setStorage } from '../../../lib/data-layer/client/storage';
import { createInMemoryStorage } from '../../../lib/logic/storage/in-memory';
import type { Storage } from '../../../lib/logic/storage/types';
import {
  addBindAction,
  addBindProp,
  addBindVariable,
  bindEvent,
  removeInteractionStates,
  removeRoot,
  removeStateVariable,
  renameRoot,
  retypeStateVariable,
  setStateVariableValue,
  spliceDuplicate,
  spliceAddWidget,
  spliceInsertComponent,
  toggleTopLevel,
  undoCode,
} from './store';
import * as core from './store-core';
import { refreshRoots, refreshUiFiles, selectRootFile, state } from './store-core';

vi.mock('../../../lib/logic/code-parser', () => ({
  getCodeParser: () => ({
    parse: async (filename: string, source: string) => {
      const { program, comments, errors } = parseSync(filename, source);
      return { program, comments, errors };
    },
  }),
}));

const component = (name: string, from = '@dcl/sdk/react-ecs') =>
  `import ReactEcs, { UiEntity } from '${from}'

export const ${name} = () => <UiEntity uiTransform={{ width: 300 }} />
`;

const PANEL = 'src/client/ui/Panel.tsx';
const HUD = 'src/ui/Hud.tsx';

let storage: Storage;

const write = (path: string, text: string) =>
  storage.writeFile(path, new TextEncoder().encode(text) as unknown as Buffer);
const read = async (path: string) =>
  new TextDecoder().decode((await storage.readFile(path)) as unknown as Uint8Array);
const errorsIn = async (path: string) => parseSync(path, await read(path)).errors;

const open = async (filename: string) => {
  await refreshRoots();
  await refreshUiFiles();
  await selectRootFile(filename);
  return state.parsed!.root.entity as unknown as number;
};

beforeEach(() => {
  storage = createInMemoryStorage();
  setStorage(storage);
});

afterEach(() => setStorage(undefined as unknown as Storage));

describe('when adding an event in a UI file outside the roots', () => {
  it('should declare the UiAction type and the props parameter the action uses', async () => {
    await write(PANEL, component('Panel'));
    await open(PANEL);

    await addBindAction('onOpen');
    const source = await read(PANEL);

    expect(source).toContain('function onOpen({ state, props, value }: UiAction) {}');
    expect(source).toContain('props: NonNullable<Parameters<typeof Panel>[0]>');
    // Optional, so `setUiRenderer(Panel)` still takes it.
    expect(source).toContain('export const Panel = (props: {} = {}) =>');
    expect(await errorsIn(PANEL)).toEqual([]);
  });
});

describe('when the state of a hand-written UI file is not typed State', () => {
  const file = (declaration: string) =>
    `import ReactEcs, { UiEntity } from '@dcl/sdk/react-ecs'\n\n${declaration}\n\nexport const Panel = () => <UiEntity key={state.score} />\n`;

  it.each([
    ['has no type', 'const state = { score: 0 }'],
    [
      'has a type of another name',
      'interface HudState { score: number }\nconst state: HudState = { score: 0 }',
    ],
    [
      'has no type beside a State that is not its own',
      'type State = string\nconst state = { score: 0 }',
    ],
  ])('should type the event by the object when it %s', async (_, declaration) => {
    await write(PANEL, file(declaration));
    await open(PANEL);

    expect(await addBindAction('onTap')).toBe(true);

    expect(await read(PANEL)).toMatch(/type UiAction = \{\s*state: typeof state\b/);
    expect(await errorsIn(PANEL)).toEqual([]);
  });

  it('should refuse a variable when its type is not an interface of the file', async () => {
    const text = file('type HudState = { score: number }\nconst state: HudState = { score: 0 }');
    await write(PANEL, text);
    await open(PANEL);

    expect(await addBindVariable('lives', 'number')).toBe(false);
    await removeStateVariable('score');
    await retypeStateVariable('score', 'string');

    expect(await read(PANEL)).toBe(text);
    expect(state.error).toContain('state');
  });
});

describe('when the component of a UI file takes a parameter that is not named props', () => {
  const TITLED = `import ReactEcs, { UiEntity } from '@dcl/sdk/react-ecs'

/** @ui-action */
function onPress({ props }: any) {}

export const Panel = ({ title }: { title: string }) => <UiEntity key={title} />
`;

  it('should refuse a new event and say why, leaving the file as it was', async () => {
    await write(PANEL, TITLED);
    const entity = await open(PANEL);

    await addBindAction('onOpen');
    await bindEvent(entity, 'onMouseDown', '() => onOpen({ state, props })');

    expect(await read(PANEL)).toBe(TITLED);
    expect(state.error).toMatch(/Panel.*props/);
  });

  it('should refuse to bind a handler the file already has', async () => {
    await write(PANEL, TITLED);

    await bindEvent(await open(PANEL), 'onMouseDown', '() => onPress({ state, props })');

    expect(await read(PANEL)).toBe(TITLED);
    expect(state.error).toMatch(/Panel.*props/);
  });
});

describe('when binding a handler in a component that takes no parameter', () => {
  it('should declare the props parameter the call uses', async () => {
    await write(PANEL, component('Panel'));

    await bindEvent(await open(PANEL), 'onMouseDown', '() => onPress({ state, props })');
    const source = await read(PANEL);

    expect(source).toMatch(/export const Panel = \(props[^)]*\) =>/);
    expect(source).toContain('onMouseDown={() => onPress({ state, props })}');
    expect(await errorsIn(PANEL)).toEqual([]);
  });
});

describe('when binding a handler the file already has', () => {
  const file = (handler: string, imports = '', component = '() => <UiEntity />') =>
    `import ReactEcs, { UiEntity } from '@dcl/sdk/react-ecs'\n${imports}\n/** @ui-action */\nfunction close(${handler}) {}\n\nexport const Panel = ${component}\n`;
  const CALL = '() => close({ state, props })';

  it('should declare the state its call passes', async () => {
    await write(PANEL, file('args: unknown'));

    await bindEvent(await open(PANEL), 'onMouseDown', CALL);

    expect(await read(PANEL)).toContain('export const state: State = {}');
    expect(await read(PANEL)).toContain(`onMouseDown={${CALL}}`);
  });

  it('should pass the state the file imports', async () => {
    await write(PANEL, file('args: unknown', `import { state } from '../state'\n`));

    await bindEvent(await open(PANEL), 'onMouseDown', CALL);

    expect(await read(PANEL)).toContain(`onMouseDown={${CALL}}`);
    expect(await read(PANEL)).not.toContain('const state');
  });

  it('should call it with nothing when it takes nothing', async () => {
    const panel = '({ title }: { title: string }) => <UiEntity key={title} />';
    await write(PANEL, file('', '', panel));

    await bindEvent(await open(PANEL), 'onMouseDown', CALL);

    const source = await read(PANEL);
    expect(source).toContain('onMouseDown={() => close()}');
    expect(source).not.toMatch(/state|props/);
    expect(state.parsed!.root.bindings).toContainEqual(
      expect.objectContaining({ variable: 'close' }),
    );
  });
});

describe('when a handler names state only as its own parameter', () => {
  const file = (component: string) =>
    `import ReactEcs, { UiEntity } from '@dcl/sdk/react-ecs'\n\n/** @ui-action */\nfunction close({ state, props }: any) {}\n\nexport const Panel = ${component}\n`;
  const CALL = '() => close({ state, props })';

  it('should declare the state the file lacks and bind it', async () => {
    await write(PANEL, file('() => <UiEntity />'));

    await bindEvent(await open(PANEL), 'onMouseDown', CALL);

    expect(await read(PANEL)).toContain('export const state: State = {}');
    expect(await read(PANEL)).toContain(`onMouseDown={${CALL}}`);
    expect(state.error).toBeNull();
  });

  it.each([
    ['a local', '() => {\n  const { state } = useThing()\n  return <UiEntity />\n}'],
    ['a nested parameter', '() => <UiEntity key={list.map(state => state.id).join()} />'],
  ])('should still refuse when the component has it as %s', async (_, component) => {
    await write(PANEL, file(component));

    await bindEvent(await open(PANEL), 'onMouseDown', CALL);

    expect(await read(PANEL)).toBe(file(component));
    expect(state.error).toContain('state');
  });
});

describe('when state has a type that takes any key', () => {
  const file = (type: string) =>
    `import ReactEcs, { UiEntity } from '@dcl/sdk/react-ecs'\n\nconst state: ${type} = { score: 0 }\n\nexport const Panel = () => <UiEntity />\n`;

  it.each(['any', 'Record<string, any>', 'Record<string, number>', '{ [key: string]: unknown }'])(
    'should add a number to %s',
    async type => {
      await write(PANEL, file(type));
      await open(PANEL);

      expect(await addBindVariable('lives', 'number')).toBe(true);

      expect(await read(PANEL)).toContain('lives: 0');
    },
  );

  it('should refuse a string where the values are numbers', async () => {
    await write(PANEL, file('Record<string, number>'));
    await open(PANEL);

    expect(await addBindVariable('title', 'string')).toBe(false);
    await retypeStateVariable('score', 'string');

    expect(await read(PANEL)).toBe(file('Record<string, number>'));
  });
});

describe('when state has a type the variables must fit', () => {
  const file = (code: string) =>
    `import ReactEcs, { UiEntity } from '@dcl/sdk/react-ecs'\n\n${code}\n\nexport const Panel = () => <UiEntity />\n`;

  it('should leave an interface named State alone when state is not declared with it', async () => {
    const row = "interface State {\n  id: string\n}\nconst row: State = { id: 'a' }";
    await write(PANEL, file(`${row}\nconst state: Record<string, any> = { id: 1 }`));
    await open(PANEL);

    await addBindVariable('lives', 'number');
    expect(await read(PANEL)).toContain('lives: 0');
    await retypeStateVariable('id', 'boolean');
    await removeStateVariable('id');

    expect(await read(PANEL)).toContain(row);
    expect(await read(PANEL)).not.toContain('id: 1');
  });

  it.each(['{ [id: number]: string }', 'Record<string, { r: number; g: number; b: number }>'])(
    'should refuse a variable that does not fit %s',
    async type => {
      const source = file(`const state: ${type} = {}`);
      await write(PANEL, source);
      await open(PANEL);

      expect(await addBindVariable('title', 'string')).toBe(false);
      expect(await addBindVariable('tint', 'Color4')).toBe(false);

      expect(await read(PANEL)).toBe(source);
    },
  );
});

describe('when a GUI has an event', () => {
  it('should follow a rename in the type of the event', async () => {
    await write(HUD, component('Hud'));
    await open(HUD);
    await addBindAction('onTap');
    await vi.waitFor(async () => expect(await read(HUD)).toBe(state.source));

    await renameRoot(HUD, 'Menu');

    expect(await read('src/ui/Menu.tsx')).toContain('Parameters<typeof Menu>');
    expect(await read('src/ui/Menu.tsx')).not.toContain('Hud');
  });

  it('should name the copy in the type of the event of a duplicate', async () => {
    await write(HUD, component('Hud'));
    const entity = await open(HUD);
    await addBindAction('onTap');
    await vi.waitFor(async () => expect(await read(HUD)).toBe(state.source));

    await spliceDuplicate(entity);

    expect(state.filename).not.toBe(HUD);
    expect(await read(state.filename!)).not.toMatch(/\bHud\b/);
  });
});

describe('when another thing in the file has a member by the name of the GUI', () => {
  it.each([
    ['an enum member', 'enum Screen { Hud, Shop }\nconst first = Screen.Hud === 0'],
    ['an enum member another one uses', 'enum Screen { Hud, Shop = Hud }'],
    ['a type of a namespace', "import type * as Icons from './icons'\ntype Icon = Icons.Hud"],
    ['a type of an import', "type Icon = import('./icons').Hud"],
    ['a type its own namespace declares', 'namespace Icons { export type Hud = 1; type B = Hud }'],
    ['a dotted namespace', 'namespace Icons.Small { export type Size = 1 }'],
    ['a dotted namespace by that name', 'namespace Icons.Hud { export type Size = Hud.Size }'],
  ])('should leave %s alone in a rename', async (_, code) => {
    await write(HUD, `${component('Hud')}\n${code}\n`);
    await open(HUD);

    await renameRoot(HUD, 'Menu');

    expect(await read('src/ui/Menu.tsx')).toBe(`${component('Menu')}\n${code}\n`);
  });

  it('should follow a rename in a file that imports the GUI and has a dotted namespace', async () => {
    const importer = (name: string) =>
      `import { ${name} } from '../../ui/${name}'\n${component('Panel')}
namespace Icons.Small {
  export const icon = () => <${name} />
}
`;
    await write(HUD, component('Hud'));
    await write(PANEL, importer('Hud'));
    await open(HUD);

    await renameRoot(HUD, 'Menu');

    expect(await read(PANEL)).toBe(importer('Menu'));
    expect(state.filename).toBe('src/ui/Menu.tsx');
  });

  it.each([
    ['a type', 'type', 'namespace T { export type Hud = Parameters<typeof Hud>[0] }'],
    ['an interface', 'type', 'namespace T { interface Hud { of: typeof Hud } }'],
    ['a value', 'value', 'namespace T { const Hud = 1; const b = Hud; type C = Hud }'],
  ])(
    'should follow a rename in a namespace that declares only %s by that name',
    async (_, kind, code) => {
      await write(HUD, `${component('Hud')}\n${code}\n`);
      await open(HUD);

      await renameRoot(HUD, 'Menu');

      const renamed =
        kind === 'type'
          ? code.replace('typeof Hud', 'typeof Menu')
          : code.replace('type C = Hud', 'type C = Menu');
      expect(await read('src/ui/Menu.tsx')).toBe(`${component('Menu')}\n${renamed}\n`);
    },
  );

  it('should keep the name of the GUI in a file with the new name in a namespace', async () => {
    const code = `${component('Panel')}
namespace Icons {
  export const Menu = () => null
  export const icon = () => <Hud />
}
`;
    await write(HUD, component('Hud'));
    await write(PANEL, `import { Hud } from '../../ui/Hud'\n${code}`);
    await open(HUD);

    await renameRoot(HUD, 'Menu');

    expect(await read(PANEL)).toBe(`import { Menu as Hud } from '../../ui/Menu'\n${code}`);
  });

  it.each([
    ['a parameter by that name', 'export function f(Hud: number) {\n  return Hud\n}'],
    ['an optional parameter by that name', 'export function f(Hud?: number) {\n  return Hud\n}'],
    ['a parameter typed by the name', 'export const f = (Hud: Hud) => Hud'],
  ])('should keep the type of %s in a rename and a copy', async (_, code) => {
    await write(HUD, `${component('Hud')}\n${code}\n`);
    await open(HUD);

    await core.duplicateRootUnlocked(HUD);
    const copy = state.filename!.replace(/^.*\/|\.tsx$/g, '');
    expect(copy).not.toBe('Hud');
    expect(await read(state.filename!)).toBe(`${component(copy)}\n${code.replace(/Hud/g, copy)}\n`);
    await renameRoot(HUD, 'Menu');

    expect(await read('src/ui/Menu.tsx')).toBe(
      `${component('Menu')}\n${code.replace(/Hud/g, 'Menu')}\n`,
    );
  });

  it('should keep the type the GUI itself is declared with in a rename', async () => {
    const typed = (name: string) =>
      component(name).replace(`const ${name} =`, `const ${name}: ReactEcs.FC<{ a: string }> =`);
    await write(HUD, typed('Hud'));
    await open(HUD);

    await renameRoot(HUD, 'Menu');

    expect(typed('Menu')).toContain('FC<');
    expect(await read('src/ui/Menu.tsx')).toBe(typed('Menu'));
  });

  it('should follow a rename in a type an element is given', async () => {
    await write(HUD, `${component('Hud')}\nconst list = <List<typeof Hud> />\n`);
    await open(HUD);

    await renameRoot(HUD, 'Menu');

    expect(await read('src/ui/Menu.tsx')).toContain('<List<typeof Menu> />');
  });
});

describe('when a color is the first variable of a new GUI', () => {
  it('should write a type that needs no import', async () => {
    await write(HUD, component('Hud'));
    await open(HUD);

    await addBindVariable('tint', 'Color4');
    expect(state.source).not.toContain('Color4');
    expect(state.bindingSurface.variables).toContainEqual(
      expect.objectContaining({ name: 'tint', type: 'Color4' }),
    );

    await addBindVariable('score', 'number');
    await retypeStateVariable('score', 'Color4');
    expect(state.source).not.toContain('Color4');
  });
});

describe('when a color or a list is given a default', () => {
  it('should write a value of its type', async () => {
    await write(HUD, component('Hud'));
    await open(HUD);

    await addBindVariable('tint', 'Color4', '#ff0000');
    await addBindVariable('items', 'string[]', 'sword, shield');
    expect(state.source).toContain('tint: { r: 1, g: 0, b: 0, a: 1 }');
    expect(state.source).toMatch(/items: \[['"]sword['"], ['"]shield['"]\]/);

    await setStateVariableValue('tint', 'Color4', '#0000ff');
    await setStateVariableValue('items', 'string[]', 'bow');
    expect(state.source).toContain('tint: { r: 0, g: 0, b: 1, a: 1 }');
    expect(state.source).toMatch(/items: \[['"]bow['"]\]/);
  });
});

describe('when an existing color is given a default that is no color', () => {
  it('should keep the color and say why', async () => {
    await write(HUD, component('Hud'));
    await open(HUD);
    await addBindVariable('tint', 'Color4', '#ff0000');
    const source = state.source;

    await setStateVariableValue('tint', 'Color4', '#ff00');
    expect(state.source).toBe(source);
    expect(state.error).toContain('#ff00');

    await setStateVariableValue('tint', 'Color4', '#00f');
    expect(state.source).toContain('tint: { r: 0, g: 0, b: 1, a: 1 }');
    expect(state.error).toBeNull();
  });
});

describe('when two elements share their interaction states', () => {
  const file = (elements: string) =>
    `import ReactEcs, { UiEntity } from '@dcl/sdk/react-ecs'\nimport { useInteraction } from './interaction'\n\nexport const Hud = () => {\n  const box = useInteraction({ base: { key: 'a' } })\n  return (\n    <UiEntity>\n${elements}\n    </UiEntity>\n  )\n}\n`;
  const child = () => state.parsed!.root.children[0].entity as unknown as number;

  it('should keep the states of the other copy, and drop them with the last one', async () => {
    await write(HUD, file('      <UiEntity {...box} />'));
    await open(HUD);
    await spliceDuplicate(child());

    await removeInteractionStates(child());
    expect(state.source).toContain('const box = useInteraction(');
    expect(state.source.match(/\{\.\.\.box\}/g)).toHaveLength(1);

    const other = state.parsed!.root.children[1].entity as unknown as number;
    await removeInteractionStates(other);
    expect(state.source).not.toContain('box');
  });
});

describe('when the interaction states share their statement with something else', () => {
  const CALL = "box = useInteraction({ base: { key: 'a' } })";
  const file = (declarations: string) =>
    `import ReactEcs, { UiEntity } from '@dcl/sdk/react-ecs'\nimport { useInteraction } from './interaction'\n\nexport const Hud = () => {\n  const ${declarations}\n  return (\n    <UiEntity>\n      <UiEntity {...box} />\n    </UiEntity>\n  )\n}\n`;

  it.each([
    ['before', `${CALL}, size = 5`, 'const size = 5'],
    ['after', `size = 5, ${CALL}`, 'const size = 5'],
    ['between', `size = 5, ${CALL}, gap = 2`, 'const size = 5, gap = 2'],
    ['read by', `${CALL}, copy = box`, `const ${CALL}, copy = box`],
  ])('should keep what they stand %s', async (_, declarations, kept) => {
    await write(HUD, file(declarations));
    await open(HUD);

    await removeInteractionStates(state.parsed!.root.children[0].entity as unknown as number);

    expect(state.source.replace(/\s+/g, ' ').replace(/"/g, "'")).toContain(kept);
    expect(state.source).not.toContain('{...box}');
    expect(await errorsIn(HUD)).toHaveLength(0);
  });
});

describe('when a file changed in an IDE while another one was open', () => {
  it('should not undo over the change', async () => {
    await write(PANEL, component('Panel'));
    await write(HUD, component('Hud'));
    await open(PANEL);
    await addBindVariable('score', 'number');
    await vi.waitFor(async () => expect(await read(PANEL)).toContain('score'));
    await selectRootFile(HUD);
    const theirs = `// theirs\n${await read(PANEL)}`;
    await write(PANEL, theirs);

    await selectRootFile(PANEL);

    expect(state.canUndo).toBe(false);
    expect(await undoCode()).toBe(false);
    expect(await read(PANEL)).toBe(theirs);
  });

  it('should not undo over it after an edit made without opening the file', async () => {
    await write(HUD, component('Hud'));
    await write('src/ui/Menu.tsx', component('Menu'));
    await open(HUD);
    await addBindVariable('score', 'number');
    await vi.waitFor(async () => expect(await read(HUD)).toBe(state.source));
    await selectRootFile('src/ui/Menu.tsx');
    await write(HUD, `// theirs\n${await read(HUD)}`);

    await toggleTopLevel(HUD);
    await selectRootFile(HUD);

    expect(state.source).toContain('// theirs');
    expect(state.canUndo).toBe(false);
  });

  it('should still undo after opening another file, when nothing changed', async () => {
    await write(PANEL, component('Panel'));
    await write(HUD, component('Hud'));
    await open(PANEL);
    await addBindVariable('score', 'number');
    await vi.waitFor(async () => expect(await read(PANEL)).toBe(state.source));

    await selectRootFile(HUD);
    await selectRootFile(PANEL);

    expect(await undoCode()).toBe(true);
    expect(state.source).not.toContain('score');
  });
});

describe('when the open file changes on disk while a GUI is being dropped on it', () => {
  it('should leave the changed file as it is and say so', async () => {
    await write(PANEL, component('Panel'));
    await write(HUD, component('Hud'));
    const entity = await open(PANEL);
    const theirs = `// a longer first line, which moves every node down\n${component('Panel')}`;
    const readFile = storage.readFile.bind(storage);
    vi.spyOn(storage, 'readFile').mockImplementation(async path => {
      if (path === HUD) await core.loadAndParse(PANEL, theirs, { persist: false });
      return readFile(path);
    });

    await spliceInsertComponent(entity, 'Hud');

    expect(state.source).toBe(theirs);
    expect(state.error).toMatch(/changed/);
  });
});

describe('when a UI file already uses the name state for something else', () => {
  it.each([
    ['imports it', `import { state } from '../state'\n`, `() => <UiEntity key={state.id} />`],
    [
      'has it as a local',
      '',
      `() => {\n  const [state] = useThing()\n  return <UiEntity key={state} />\n}`,
    ],
    ['exports a module by it', `export * as state from '../state'\n`, `() => <UiEntity />`],
    ['exports it from a module', `export { state } from '../state'\n`, `() => <UiEntity />`],
    ['exports another name as it', `const a = 1\nexport { a as state }\n`, `() => <UiEntity />`],
    ['gives it to a module', `import state = require('../state')\n`, `() => <UiEntity />`],
    ['gives State to a type', `import State = ReactEcs.JSX\n`, `() => <UiEntity />`],
  ])('should refuse an event and a variable when it %s', async (_, imports, body) => {
    const text = `import ReactEcs, { UiEntity } from '@dcl/sdk/react-ecs'\n${imports}\nexport const Panel = ${body}\n`;
    await write(PANEL, text);
    await open(PANEL);

    expect(await addBindAction('onOpen')).toBe(false);
    expect(await addBindVariable('score', 'number')).toBe(false);

    expect(await read(PANEL)).toBe(text);
    expect(state.error).toMatch(/uses the name state/i);
  });
});

describe('when adding an input to a UI file', () => {
  it('should list it, so it can be bound and is not added twice', async () => {
    await write(PANEL, component('Panel'));
    await open(PANEL);

    await addBindProp('title', 'string');

    expect(await read(PANEL)).toContain('(props: { title?: string } = {}) =>');
    expect(state.bindingSurface.variables).toContainEqual(
      expect.objectContaining({ name: 'title', expr: 'props.title' }),
    );
  });

  it('should not offer the fields of a destructured parameter, which props.x does not reach', async () => {
    await write(
      PANEL,
      `import ReactEcs, { UiEntity } from '@dcl/sdk/react-ecs'\n\nexport const Panel = ({ title }: { title: string }) => <UiEntity key={title} />\n`,
    );
    await open(PANEL);

    await addBindProp('size', 'number');

    expect(state.bindingSurface.variables).toEqual([]);
    expect(await read(PANEL)).not.toContain('size');
    expect(state.error).toMatch(/Panel.*props/);
  });
});

describe('when a widget name means something else in the file', () => {
  const file = (imports: string, rest = '') =>
    `import ReactEcs from '@dcl/sdk/react-ecs'\n${imports}\n${rest}\nexport const Panel = () => <UiEntity uiTransform={{ width: 300 }} />\n`;

  it('should not add the widget to a type-only import', async () => {
    await write(
      PANEL,
      file(
        `import type { EntityPropTypes } from '@dcl/sdk/react-ecs'\nimport { UiEntity } from '@dcl/sdk/react-ecs'`,
      ),
    );

    await spliceAddWidget(await open(PANEL), 'inside', 'Label');

    expect(await read(PANEL)).toContain(
      "import type { EntityPropTypes } from '@dcl/sdk/react-ecs'",
    );
    expect(await read(PANEL)).toContain("import { UiEntity, Label } from '@dcl/sdk/react-ecs'");
  });

  it('should import the widget under its own name when the file only has an alias of it', async () => {
    await write(PANEL, file(`import { Label as Text, UiEntity } from '@dcl/sdk/react-ecs'`));

    await spliceAddWidget(await open(PANEL), 'inside', 'Label');

    expect(await read(PANEL)).toContain('import { Label as Text, UiEntity, Label } from');
  });

  it('should refuse a widget when the file has its own component by that name', async () => {
    const text = file(
      `import { UiEntity } from '@dcl/sdk/react-ecs'`,
      `const Button = () => <UiEntity />`,
    ).replace('export const Panel', 'const x = 1\nexport const Panel');
    await write(PANEL, text);

    await spliceAddWidget(await open(PANEL), 'inside', 'Button');

    expect(await read(PANEL)).toBe(text);
    expect(state.error).toContain('Button');
  });
});

describe('when adding a widget to a file that imports @dcl/react-ecs itself', () => {
  it('should import the widget from that same module', async () => {
    await write(PANEL, component('Panel', '@dcl/react-ecs'));

    await spliceAddWidget(await open(PANEL), 'inside', 'Label');
    const source = await read(PANEL);

    expect(source).toContain("import ReactEcs, { UiEntity, Label } from '@dcl/react-ecs'");
    expect(source).not.toContain('@dcl/sdk/react-ecs');
  });

  it('should not import again a name the file already has', async () => {
    await write(
      PANEL,
      `import ReactEcs, { UiEntity } from '@dcl/react-ecs'
import { Label } from '@dcl/sdk/react-ecs'

export const Panel = () => <UiEntity uiTransform={{ width: 300 }} />
`,
    );

    await spliceAddWidget(await open(PANEL), 'inside', 'Label');

    expect((await read(PANEL)).match(/\bLabel\b[^<\n]*from/g)).toHaveLength(1);
  });
});

describe('when a UI file outside the roots uses a GUI', () => {
  const scene = async () => {
    await write(HUD, component('Hud'));
    await write(PANEL, component('Panel'));
    await spliceInsertComponent(await open(PANEL), 'Hud');
  };

  it('should refuse to delete that GUI, naming the file', async () => {
    await scene();

    expect(await removeRoot(HUD)).toEqual(['client/ui/Panel.tsx']);
    expect(await storage.exists(HUD)).toBe(true);
  });

  it('should follow the GUI to its new name', async () => {
    await scene();

    await renameRoot(HUD, 'Status');
    const source = await read(PANEL);

    expect(source).toContain("import { Status } from '../../ui/Status'");
    expect(source).toContain('<Status />');
    expect(source).not.toContain('Hud');
  });

  it('should not count a file that only has a component of its own by that name', async () => {
    await write(HUD, component('Hud'));
    await write(
      PANEL,
      `import ReactEcs, { UiEntity } from '@dcl/sdk/react-ecs'

const Hud = () => <UiEntity />

export const Panel = () => <UiEntity><Hud /></UiEntity>
`,
    );
    await open(HUD);

    expect(await removeRoot(HUD)).toBeNull();
    expect(await storage.exists(HUD)).toBe(false);
  });
});

describe('when dropping a GUI into a UI file that the GUI itself renders', () => {
  it('should refuse, since the two would render each other without end', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await write(PANEL, component('Panel'));
    await write(
      HUD,
      `import ReactEcs, { UiEntity } from '@dcl/sdk/react-ecs'
import { Panel } from '../client/ui/Panel'

export const Hud = () => <UiEntity><Panel /></UiEntity>
`,
    );
    const before = component('Panel');

    await spliceInsertComponent(await open(PANEL), 'Hud');

    expect(await read(PANEL)).toBe(before);
    expect(warn).toHaveBeenCalledWith(
      '[code-mode] refused to nest',
      'Hud',
      '(would create a cycle)',
    );
    warn.mockRestore();
  });
});

describe('when renaming a GUI that a UI file passes by value', () => {
  it('should keep the name the rest of the file uses', async () => {
    await write(HUD, component('Hud'));
    await write(
      PANEL,
      `import ReactEcs, { ReactEcsRenderer, UiEntity } from '@dcl/sdk/react-ecs'
import { Hud } from '../../ui/Hud'

export const Panel = () => <UiEntity><Hud /></UiEntity>
ReactEcsRenderer.setUiRenderer(Hud)
`,
    );
    await open(HUD);

    await renameRoot(HUD, 'Status');
    const source = await read(PANEL);

    expect(source).toContain("import { Status as Hud } from '../../ui/Status'");
    expect(source).toContain('setUiRenderer(Hud)');
    expect(source).toContain('<Hud />');
  });

  it('should alias it when the file has its own component by the new name', async () => {
    await write(HUD, component('Hud'));
    await write(
      PANEL,
      `import ReactEcs, { UiEntity } from '@dcl/sdk/react-ecs'
import { Hud } from '../../ui/Hud'

const Status = 1
export const Panel = () => <UiEntity key={Status}><Hud /></UiEntity>
`,
    );
    await open(HUD);

    await renameRoot(HUD, 'Status');

    expect(await read(PANEL)).toContain("import { Status as Hud } from '../../ui/Status'");
  });
});

describe('when dropping a GUI that only shares data with the open one', () => {
  it('should allow it', async () => {
    const SHOP = 'src/ui/Shop.tsx';
    await write(SHOP, `${component('Shop')}export const state = {}\n`);
    await write(
      HUD,
      component('Hud').replace(
        '\n\n',
        "\nimport { state } from './Shop'\nconst shared = state\n\n",
      ),
    );

    await spliceInsertComponent(await open(SHOP), 'Hud');

    expect(await read(SHOP)).toContain('<Hud />');
  });
});

describe('when dropping a GUI would loop through another UI file', () => {
  const MID = 'src/client/Mid.tsx';
  const uses = (name: string, child: string, from: string) =>
    `import ReactEcs, { UiEntity } from '@dcl/sdk/react-ecs'\nimport { ${child} } from '${from}'\n\nexport const ${name} = () => <UiEntity><${child} /></UiEntity>\n`;

  it('should refuse it in a UI file', async () => {
    await write(HUD, uses('Hud', 'Mid', '../client/Mid'));
    await write(MID, uses('Mid', 'Panel', './ui/Panel'));
    await write(PANEL, component('Panel'));

    await spliceInsertComponent(await open(PANEL), 'Hud');

    expect(await read(PANEL)).toBe(component('Panel'));
  });

  it('should refuse it through a file that only re-exports the component', async () => {
    await write(HUD, uses('Hud', 'Panel', '../client'));
    await write('src/client/index.ts', `export { Panel } from './ui/Panel'\n`);
    await write(PANEL, component('Panel'));

    await spliceInsertComponent(await open(PANEL), 'Hud');

    expect(await read(PANEL)).toBe(component('Panel'));
  });

  it('should refuse it in a GUI', async () => {
    const SHOP = 'src/ui/Shop.tsx';
    await write(HUD, uses('Hud', 'Mid', '../client/Mid'));
    await write(MID, uses('Mid', 'Shop', '../ui/Shop'));
    await write(SHOP, component('Shop'));

    await spliceInsertComponent(await open(SHOP), 'Hud');

    expect(await read(SHOP)).toBe(component('Shop'));
  });
});

describe('when renaming a GUI to the same name in another case', () => {
  it('keeps the file through a rename that only changes case, on a disk that ignores case', async () => {
    const files = new Map<string, string>();
    const key = (path: string) => path.toLowerCase();
    const storage = createInMemoryStorage();
    const caseless: Storage = {
      ...storage,
      readFile: async path => {
        const text = files.get(key(path));
        if (text === undefined) throw new Error(`ENOENT: ${path}`);
        return new TextEncoder().encode(text) as unknown as Buffer;
      },
      writeFile: async (path, content) => {
        files.set(key(path), new TextDecoder().decode(content as unknown as Uint8Array));
      },
      exists: async path => files.has(key(path)),
      delete: async path => {
        files.delete(key(path));
      },
      list: async dir =>
        dir === 'src/ui'
          ? [...files.keys()]
              .filter(path => path.startsWith('src/ui/'))
              .map(path => ({
                name: path === 'src/ui/hud.tsx' ? 'Hud.tsx' : path.slice(7),
                isDirectory: false,
              }))
          : [],
    };
    files.set(
      'src/ui/hud.tsx',
      `import ReactEcs, { UiEntity } from '@dcl/sdk/react-ecs'\n\nexport const Hud = () => <UiEntity />\n`,
    );
    setStorage(caseless);
    await refreshRoots();

    await renameRoot('src/ui/Hud.tsx', 'HUD');

    expect(files.get('src/ui/hud.tsx')).toContain('export const HUD = ');
  });
});
