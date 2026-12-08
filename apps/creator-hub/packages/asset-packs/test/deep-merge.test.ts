import { describe, it, expect } from 'vitest';
import { Schemas } from '@dcl/ecs';
import { createComponentFramework } from '../src/versioning/framework';

describe('Deep Merge Schemas', () => {
  it('should merge nested plain objects', () => {
    const registry = {
      'test::Component': [
        {
          config: Schemas.Map({
            database: Schemas.Map({
              host: Schemas.String,
              port: Schemas.Int,
            }),
          }),
        },
        {
          config: Schemas.Map({
            database: Schemas.Map({
              password: Schemas.String,
            }),
          }),
        },
      ],
    } as const;

    const { VERSIONS_REGISTRY } = createComponentFramework(registry);
    const v1 = VERSIONS_REGISTRY['test::Component'][1];

    const dbProps = (v1.component.config.jsonSchema as any).properties.database.properties;

    expect(dbProps).toHaveProperty('host');
    expect(dbProps).toHaveProperty('port');
    expect(dbProps).toHaveProperty('password');
  });

  it('should add new top-level properties', () => {
    const registry = {
      'test::Component': [{ foo: Schemas.Int }, { bar: Schemas.String }],
    } as const;

    const { VERSIONS_REGISTRY } = createComponentFramework(registry);
    const v1 = VERSIONS_REGISTRY['test::Component'][1];

    expect(v1.component).toHaveProperty('foo');
    expect(v1.component).toHaveProperty('bar');
  });

  it('should replace when types conflict', () => {
    const registry = {
      'test::Component': [{ foo: Schemas.Int }, { foo: Schemas.String }],
    } as const;

    const { VERSIONS_REGISTRY } = createComponentFramework(registry);
    const v1 = VERSIONS_REGISTRY['test::Component'][1];

    expect(v1.component.foo.jsonSchema.serializationType).toBe('utf8-string');
  });

  it('should work through multiple versions', () => {
    const registry = {
      'test::Component': [
        {
          config: Schemas.Map({
            a: Schemas.Int,
          }),
        },
        {
          config: Schemas.Map({
            b: Schemas.String,
          }),
        },
        {
          config: Schemas.Map({
            c: Schemas.Boolean,
          }),
        },
      ],
    } as const;

    const { VERSIONS_REGISTRY } = createComponentFramework(registry);
    const v2 = VERSIONS_REGISTRY['test::Component'][2];

    const configProps = (v2.component.config.jsonSchema as any).properties;

    expect(configProps).toHaveProperty('a');
    expect(configProps).toHaveProperty('b');
    expect(configProps).toHaveProperty('c');
  });

  it('should handle 3 levels of nesting', () => {
    const registry = {
      'test::Component': [
        {
          level1: Schemas.Map({
            level2: Schemas.Map({
              level3: Schemas.Map({
                a: Schemas.Int,
                b: Schemas.String,
              }),
            }),
          }),
        },
        {
          level1: Schemas.Map({
            level2: Schemas.Map({
              level3: Schemas.Map({
                c: Schemas.Boolean,
              }),
            }),
          }),
        },
      ],
    } as const;

    const { VERSIONS_REGISTRY } = createComponentFramework(registry);
    const v1 = VERSIONS_REGISTRY['test::Component'][1];

    const level3Props = (v1.component.level1.jsonSchema as any).properties.level2.properties.level3
      .properties;

    expect(level3Props).toHaveProperty('a');
    expect(level3Props).toHaveProperty('b');
    expect(level3Props).toHaveProperty('c');
  });

  it('should merge multiple nested Maps at same level', () => {
    const registry = {
      'test::Component': [
        {
          config: Schemas.Map({
            database: Schemas.Map({
              host: Schemas.String,
            }),
            cache: Schemas.Map({
              ttl: Schemas.Int,
            }),
          }),
        },
        {
          config: Schemas.Map({
            database: Schemas.Map({
              port: Schemas.Int,
            }),
            cache: Schemas.Map({
              maxSize: Schemas.Int,
            }),
          }),
        },
      ],
    } as const;

    const { VERSIONS_REGISTRY } = createComponentFramework(registry);
    const v1 = VERSIONS_REGISTRY['test::Component'][1];

    const configProps = (v1.component.config.jsonSchema as any).properties;
    const dbProps = configProps.database.properties;
    const cacheProps = configProps.cache.properties;

    expect(dbProps).toHaveProperty('host');
    expect(dbProps).toHaveProperty('port');
    expect(cacheProps).toHaveProperty('ttl');
    expect(cacheProps).toHaveProperty('maxSize');
  });

  it('should handle adding new nested Map', () => {
    const registry = {
      'test::Component': [
        {
          config: Schemas.Map({
            timeout: Schemas.Int,
          }),
        },
        {
          config: Schemas.Map({
            database: Schemas.Map({
              host: Schemas.String,
            }),
          }),
        },
      ],
    } as const;

    const { VERSIONS_REGISTRY } = createComponentFramework(registry);
    const v1 = VERSIONS_REGISTRY['test::Component'][1];

    const configProps = (v1.component.config.jsonSchema as any).properties;

    expect(configProps).toHaveProperty('timeout');
    expect(configProps).toHaveProperty('database');
    expect(configProps.database.properties).toHaveProperty('host');
  });

  it('should replace non-Map with Map', () => {
    const registry = {
      'test::Component': [{ config: Schemas.Int }, { config: Schemas.Map({ value: Schemas.Int }) }],
    } as const;

    const { VERSIONS_REGISTRY } = createComponentFramework(registry);
    const v1 = VERSIONS_REGISTRY['test::Component'][1];

    expect(v1.component.config.jsonSchema.serializationType).toBe('map');
    const configProps = (v1.component.config.jsonSchema as any).properties;
    expect(configProps).toHaveProperty('value');
  });

  it('should work with Optional wrapped Maps', () => {
    const registry = {
      'test::Component': [
        {
          config: Schemas.Optional(
            Schemas.Map({
              a: Schemas.Int,
            }),
          ),
        },
        {
          config: Schemas.Optional(
            Schemas.Map({
              b: Schemas.String,
            }),
          ),
        },
      ],
    } as const;

    const { VERSIONS_REGISTRY } = createComponentFramework(registry);
    const v1 = VERSIONS_REGISTRY['test::Component'][1];

    expect(v1.component.config.jsonSchema.serializationType).toBe('optional');

    const innerSchema = (v1.component.config.jsonSchema as any).optionalJsonSchema;
    expect(innerSchema.serializationType).toBe('map');
    expect(innerSchema.properties).toHaveProperty('a');
    expect(innerSchema.properties).toHaveProperty('b');
  });

  it('should handle Arrays (non-mergeable)', () => {
    const registry = {
      'test::Component': [
        { items: Schemas.Array(Schemas.Int) },
        { items: Schemas.Array(Schemas.String) },
      ],
    } as const;

    const { VERSIONS_REGISTRY } = createComponentFramework(registry);
    const v1 = VERSIONS_REGISTRY['test::Component'][1];

    expect(v1.component.items.jsonSchema.serializationType).toBe('array');
    const itemSchema = (v1.component.items.jsonSchema as any).items;
    expect(itemSchema.serializationType).toBe('utf8-string');
  });

  it.skip('should merge complex real-world structure with Arrays', () => {
    const registry = {
      'inspector::Config': [
        {
          sections: Schemas.Optional(
            Schemas.Array(
              Schemas.Map({
                id: Schemas.String,
                items: Schemas.Array(
                  Schemas.Map({
                    component: Schemas.String,
                    widget: Schemas.String,
                  }),
                ),
              }),
            ),
          ),
        },
        {
          sections: Schemas.Optional(
            Schemas.Array(
              Schemas.Map({
                items: Schemas.Array(
                  Schemas.Map({
                    label: Schemas.Optional(Schemas.String),
                  }),
                ),
              }),
            ),
          ),
        },
        {
          sections: Schemas.Optional(
            Schemas.Array(
              Schemas.Map({
                columns: Schemas.Optional(Schemas.Number),
              }),
            ),
          ),
        },
      ],
    } as const;

    const { VERSIONS_REGISTRY } = createComponentFramework(registry);
    const v2 = VERSIONS_REGISTRY['inspector::Config'][2];

    expect(v2.component.sections.jsonSchema.serializationType).toBe('optional');

    const arraySchema = (v2.component.sections.jsonSchema as any).optionalJsonSchema;
    expect(arraySchema.serializationType).toBe('array');

    const sectionProps = arraySchema.items.properties;
    expect(sectionProps).toHaveProperty('id');
    expect(sectionProps).toHaveProperty('columns');
    expect(sectionProps).toHaveProperty('items');

    const itemProps = sectionProps.items.items.properties;
    expect(itemProps).toHaveProperty('component');
    expect(itemProps).toHaveProperty('widget');
    expect(itemProps).toHaveProperty('label');
  });
});
