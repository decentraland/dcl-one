import { useCallback } from 'react';
import type { ConnectDragSource, ConnectDropTarget } from 'react-dnd';

export function useDndRef(connect: ConnectDragSource | ConnectDropTarget) {
  return useCallback(
    (node: HTMLElement | null) => {
      connect(node);
    },
    [connect],
  );
}
