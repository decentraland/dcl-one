import type { Entity, IEngine } from '@dcl/ecs';
import { Engine } from '@dcl/ecs';

import type { EditorComponents } from '../components';
import { createEditorComponents } from '../components';
import { GizmoType } from '../../utils/gizmo';
import { updateSelectedEntities } from './update-selected-entities';

vi.mock('../../../redux/store', () => ({ store: { dispatch: vi.fn() } }));

describe('updateSelectedEntities', () => {
  const [A, B, C, CHILD, GRANDCHILD] = [512, 513, 514, 515, 516] as Entity[];
  let engine: IEngine;
  let Selection: EditorComponents['Selection'];

  const select = (...args: Parameters<ReturnType<typeof updateSelectedEntities>>) =>
    updateSelectedEntities(engine)(...args);
  const selected = () =>
    Array.from(engine.getEntitiesWith(Selection))
      .map(([entity]) => entity)
      .sort((a, b) => a - b);

  beforeEach(() => {
    engine = Engine();
    const components = createEditorComponents(engine);
    Selection = components.Selection;
    components.Nodes.create(engine.RootEntity, {
      value: [
        { entity: engine.RootEntity, children: [A, B, C] },
        { entity: A, children: [CHILD] },
        { entity: B, children: [] },
        { entity: C, children: [] },
        { entity: CHILD, children: [GRANDCHILD] },
        { entity: GRANDCHILD, children: [] },
      ],
    });
    Selection.create(B, { gizmo: GizmoType.SCALE });
  });

  it('should replace the selection and keep the current tool', () => {
    select([A, C], 'replace');
    expect(selected()).toEqual([A, C]);
    expect(Selection.get(A).gizmo).toBe(GizmoType.SCALE);
  });

  it('should add to the selection without toggling what is already selected', () => {
    select([B, C], 'add');
    expect(selected()).toEqual([B, C]);
  });

  it('should remove from the selection', () => {
    select([C], 'add');
    select([A, B], 'remove');
    expect(selected()).toEqual([C]);
  });

  it('should leave out descendants of a selected entity', () => {
    select([GRANDCHILD, A, C], 'replace');
    expect(selected()).toEqual([A, C]);
  });

  it('should replace a selected descendant when its ancestor is added', () => {
    select([GRANDCHILD], 'replace');
    select([A], 'add');
    expect(selected()).toEqual([A]);
  });

  it.each([
    ['an empty area', [], 'replace'],
    ['the last selected entity is removed', [B], 'remove'],
  ] as const)('should select the scene root when %s', (_, entities, mode) => {
    select([...entities], mode);
    expect(selected()).toEqual([engine.RootEntity]);
  });

  it('should stop selecting the root once something is added', () => {
    select([], 'replace');
    select([C], 'add');
    expect(selected()).toEqual([C]);
  });

  it('should keep a selected spawn point on an empty area', () => {
    Selection.deleteFrom(B);
    Selection.create(engine.PlayerEntity, { gizmo: GizmoType.FREE });
    select([], 'replace');
    expect(selected()).toEqual([engine.PlayerEntity]);
  });
});
