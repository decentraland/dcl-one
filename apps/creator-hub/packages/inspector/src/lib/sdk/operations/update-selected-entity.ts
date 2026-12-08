import type { Entity, IEngine } from '@dcl/ecs';
import { store } from '../../../redux/store';
import { clearError, error, ErrorType } from '../../../redux/sdk';
import { GizmoType } from '../../utils/gizmo';
import type { EditorComponents, Node } from '../components';
import { EditorComponentNames } from '../components';

function isAncestorOf(ancestorId: Entity, targetId: Entity, nodes: Node[]): boolean {
  const ancestorEntity = nodes.find(node => node.entity === ancestorId);

  if (!ancestorEntity || !ancestorEntity.children || ancestorEntity.children.length === 0) {
    return false;
  }

  if (ancestorEntity.children.includes(targetId)) {
    return true;
  }

  return ancestorEntity.children.some((childId: Entity) => isAncestorOf(childId, targetId, nodes));
}

// The tool picked while nothing is selected, applied to the next selection.
const preferredGizmos = new WeakMap<IEngine, GizmoType>();

export function setPreferredGizmo(engine: IEngine) {
  return function setPreferredGizmo(gizmo: GizmoType) {
    preferredGizmos.set(engine, gizmo);
  };
}

export function getPreferredGizmo(engine: IEngine) {
  return function getPreferredGizmo(): GizmoType {
    return preferredGizmos.get(engine) ?? GizmoType.FREE;
  };
}

export function updateSelectedEntity(engine: IEngine) {
  return function updateSelectedEntity(
    entity: Entity,
    multiple: boolean = false,
    preferredGizmo?: GizmoType,
  ) {
    let gizmo = getPreferredGizmo(engine)();
    let deletedSelection = false;

    const Selection = engine.getComponent(
      EditorComponentNames.Selection,
    ) as EditorComponents['Selection'];
    const Node = engine.getComponentOrNull(EditorComponentNames.Nodes) as EditorComponents['Nodes'];

    const nodes = Array.from(engine.getEntitiesWith(Node))[0]?.[1].value ?? [];

    for (const [currentlySelectedEntity] of engine.getEntitiesWith(Selection)) {
      if (multiple && isAncestorOf(entity, currentlySelectedEntity, nodes as Node[])) {
        store.dispatch(
          error({
            error: ErrorType.AncestorSelected,
          }),
        );
        return;
      }

      if (currentlySelectedEntity !== entity) {
        gizmo = Selection.get(currentlySelectedEntity).gizmo;
        if (!multiple) {
          Selection.deleteFrom(currentlySelectedEntity);
          deletedSelection = true;
        }
      }
    }

    if (multiple && Selection.has(entity)) {
      Selection.deleteFrom(entity);
    } else if (!Selection.has(entity) || deletedSelection) {
      Selection.createOrReplace(entity, { gizmo: preferredGizmo ?? gizmo });
    }

    store.dispatch(clearError());
  };
}

export default updateSelectedEntity;
