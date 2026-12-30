import { parseSync } from 'oxc-parser';
import { describe, expect, it } from 'vitest';

import { applyEdits } from './emit-adapter';
import {
  addStateProperty,
  literalForType,
  readStateVariables,
  removeStateProperty,
  setStatePropertyType,
  setStatePropertyValue,
} from './state-convention';

// These helpers take the raw ESTree PROGRAM (not the codeToUINodes tree the
// parse-adapter spec's `parse()` returns), so obtain it via parseSync directly.
const prog = (source: string) => parseSync('State.tsx', source).program as any;

describe('when reading the typed state convention', () => {
  it('should read variables typed by the interface', () => {
    expect(
      readStateVariables(
        prog('export interface State { score: number }\nexport const state: State = { score: 0 }'),
      ),
    ).toEqual([{ name: 'score', type: 'number', value: 0 }]);
  });

  it('should infer variable types from literal initializers when untyped', () => {
    expect(readStateVariables(prog("export const state = { name: 'hi', on: true }"))).toEqual([
      { name: 'name', type: 'string', value: 'hi' },
      { name: 'on', type: 'boolean', value: true },
    ]);
  });
});

describe('when the type of state is built from an interface', () => {
  const types = (annotation: string, more = '') => {
    const src = `interface State { score: number }\n${more}\nconst state: ${annotation} = { score: START }`;
    return readStateVariables(prog(src)).map(v => v.type);
  };

  it.each([
    ['Readonly<State>'],
    ['(Partial<State>)'],
    ['State & Extra', 'interface Extra { lives: number }'],
    ['Alias', 'type Alias = Readonly<State>'],
    ['{ score: number }'],
  ])('should read the types of the variables through %s', (annotation, more) => {
    expect(types(annotation, more)).toEqual(['number']);
  });

  it.each([
    ['Record<string, State>'],
    ['Record<string, any>'],
    ['Loop', 'type Loop = Loop & Loop'],
  ])('should not take %s for the interface', (annotation, more) => {
    expect(types(annotation, more)).toEqual(['string']);
  });

  it('should write a default and an alpha that fit it', () => {
    const src =
      'interface State { score: number; tint: { r: number; g: number; b: number; a?: number } }\nconst state: Readonly<State> = { score: START, tint: { r: 1, g: 1, b: 1 } }';
    const next = applyEdits(src, setStatePropertyValue(prog(src), 'tint', 'Color4', '#ff000080'));
    expect(next).toContain('tint: { r: 1, g: 0, b: 0, a: 0.502 }');
  });
});

describe('when writing a new state property', () => {
  it('should add to a non-empty object and its interface', () => {
    const src =
      'export interface State { score: number }\nexport const state: State = { score: 0 }';
    const next = applyEdits(src, addStateProperty(prog(src), 'lives', 'number'));
    expect(readStateVariables(prog(next))).toEqual([
      { name: 'score', type: 'number', value: 0 },
      { name: 'lives', type: 'number', value: 0 },
    ]);
  });

  it('should seed the first property of an empty object + interface', () => {
    const src = 'export interface State {}\nexport const state: State = {}';
    const next = applyEdits(src, addStateProperty(prog(src), 'score', 'number'));
    expect(readStateVariables(prog(next))).toEqual([{ name: 'score', type: 'number', value: 0 }]);
  });

  it('should write into the object even when no interface types it', () => {
    const src = 'export const state = { score: 0 }';
    const next = applyEdits(src, addStateProperty(prog(src), 'name', 'string'));
    expect(readStateVariables(prog(next)).map(v => v.name)).toContain('name');
  });

  it('should return [] when there is no state object to write into', () => {
    expect(addStateProperty(prog('const x = 1'), 'y', 'number')).toEqual([]);
  });
});

describe('when the variable holds an object value', () => {
  const SOURCE = `interface State {
  score: number
}

export const state: State = {
  score: 0,
}`;

  it('should annotate a Color4 structurally, so the file needs no import', () => {
    const next = applyEdits(SOURCE, addStateProperty(prog(SOURCE), 'tint', 'Color4'));

    expect(next).toContain('tint: { r: number; g: number; b: number; a: number }');
    expect(next).toContain('tint: { r: 1, g: 1, b: 1, a: 1 }');
    expect(next).not.toContain('import');
  });

  it('should read that annotation back as Color4', () => {
    const next = applyEdits(SOURCE, addStateProperty(prog(SOURCE), 'tint', 'Color4'));

    expect(readStateVariables(prog(next))).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'tint', type: 'Color4' })]),
    );
  });

  it('should round-trip a string array', () => {
    const next = applyEdits(SOURCE, addStateProperty(prog(SOURCE), 'items', 'string[]'));

    expect(next).toContain('items: string[]');
    expect(next).toContain('items: []');
    expect(readStateVariables(prog(next))).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'items', type: 'string[]' })]),
    );
  });
});

describe('when removing a state property', () => {
  it('should remove one of several variables from the object and interface', () => {
    const src =
      'export interface State { score: number\n  lives: number }\nexport const state: State = { score: 0, lives: 3 }';
    const next = applyEdits(src, removeStateProperty(prog(src), 'score'));
    expect(readStateVariables(prog(next))).toEqual([{ name: 'lives', type: 'number', value: 3 }]);
  });

  it('should remove the last remaining variable, emptying the object (no dangling comma)', () => {
    const src = 'export interface State {}\nexport const state: State = {}';
    const seeded = applyEdits(src, addStateProperty(prog(src), 'score', 'number'));
    const next = applyEdits(seeded, removeStateProperty(prog(seeded), 'score'));
    expect(readStateVariables(prog(next))).toEqual([]);
    // Reparses cleanly (a leftover trailing comma would be a syntax error).
    expect(parseSync('State.tsx', next).errors).toHaveLength(0);
  });

  it('should return [] when the variable is absent', () => {
    expect(removeStateProperty(prog('export const state = { a: 0 }'), 'missing')).toEqual([]);
  });
});

describe('when changing a state property type', () => {
  it('should rewrite the interface type and reset the initializer to the new default', () => {
    const src =
      'export interface State { score: number }\nexport const state: State = { score: 0 }';
    const next = applyEdits(src, setStatePropertyType(prog(src), 'score', 'boolean'));
    expect(readStateVariables(prog(next))).toEqual([
      { name: 'score', type: 'boolean', value: false },
    ]);
    expect(next).toContain('score: false');
  });

  it('should reset the initializer even when no interface types the state', () => {
    const src = 'export const state = { label: 0 }';
    const next = applyEdits(src, setStatePropertyType(prog(src), 'label', 'string'));
    expect(next).toContain("label: ''");
  });
});

describe('when reading and writing default values', () => {
  it('should read the statically-evaluated default value of each variable', () => {
    const src = "export const state = { score: 5, name: 'John', on: true, neg: -3, dyn: getX() }";
    expect(readStateVariables(prog(src))).toEqual([
      { name: 'score', type: 'number', value: 5 },
      { name: 'name', type: 'string', value: 'John' },
      { name: 'on', type: 'boolean', value: true },
      { name: 'neg', type: 'number', value: -3 },
      { name: 'dyn', type: 'string', value: undefined },
    ]);
  });

  it('should seed a new variable with a provided default', () => {
    const src = 'export interface State {}\nexport const state: State = {}';
    const next = applyEdits(src, addStateProperty(prog(src), 'name', 'string', 'John'));
    expect(next).toContain('name: "John"');
    expect(readStateVariables(prog(next))).toEqual([
      { name: 'name', type: 'string', value: 'John' },
    ]);
  });

  it('should splice a new default value onto an existing variable', () => {
    const src = "export const state = { name: '' }";
    const next = applyEdits(src, setStatePropertyValue(prog(src), 'name', 'string', 'Alice'));
    expect(next).toContain('name: "Alice"');
  });

  it('should format literals per type', () => {
    expect(literalForType('number', '42')).toBe('42');
    expect(literalForType('number', 'nope')).toBe('0');
    expect(literalForType('boolean', 'true')).toBe('true');
    expect(literalForType('boolean', 'x')).toBe('false');
    expect(literalForType('string', 'hi')).toBe('"hi"');
    expect(literalForType('string', '')).toBe("''");
  });

  it.each([
    ['#ff0000', '{ r: 1, g: 0, b: 0, a: 1 }'],
    ['00ff0080', '{ r: 0, g: 1, b: 0, a: 0.502 }'],
    ['#f00', '{ r: 1, g: 0, b: 0, a: 1 }'],
    ['red', '{ r: 1, g: 1, b: 1, a: 1 }'],
    ['#12345g', '{ r: 1, g: 1, b: 1, a: 1 }'],
  ])('should write the color %s as an object', (raw, literal) => {
    expect(literalForType('Color4', raw)).toBe(literal);
  });

  it.each([
    ['a, b', '["a", "b"]'],
    ['a,,', '["a"]'],
    ['["a, b", "c"]', '["a, b", "c"]'],
    ['[1]', '["[1]"]'],
    [' ', '[]'],
  ])('should write the list %j as an array of strings', (raw, literal) => {
    expect(literalForType('string[]', raw)).toBe(literal);
  });

  const RGB = 'r: number; g: number; b: number';
  const OPAQUE = '{ r: 1, g: 0, b: 0 }';
  const HALF = '{ r: 1, g: 0, b: 0, a: 0.502 }';

  it.each([
    ['a type without alpha', `interface State { tint: { ${RGB} } }\nconst state: State`, OPAQUE],
    [
      'an optional alpha',
      `interface State { tint: { ${RGB}; a?: number } }\nconst state: State`,
      HALF,
    ],
    ['an optional alpha for any key', `const state: Record<string, { ${RGB}; a?: number }>`, HALF],
    ['no alpha for any key', `const state: { [key: string]: { ${RGB} } }`, OPAQUE],
    ['any value for any key', 'const state: Record<string, any>', HALF],
    ['a named type', 'interface State { tint: Color3 }\nconst state: State', OPAQUE],
    ['no type', 'const state', OPAQUE],
  ])(
    'should write alpha in a color that has none only where its type takes it: %s',
    (_, decl, color) => {
      const src = `${decl} = { tint: { r: 1, g: 1, b: 1 } }`;
      const next = applyEdits(src, setStatePropertyValue(prog(src), 'tint', 'Color4', '#ff000080'));
      expect(next).toBe(`${decl} = { tint: ${color} }`);
    },
  );
});
