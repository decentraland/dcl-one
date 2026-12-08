import { useId } from 'react';
import { useContextMenu } from 'react-contexify';

export type ContextMenuProps<T> = T & { contextMenuId: string };

export function withContextMenu<P extends object>(
  Component: React.ComponentType<ContextMenuProps<P>>,
): React.FC<Omit<P, 'contextMenuId'>> {
  return ({ ...props }) => {
    const id = useId();
    const { show } = useContextMenu({ id: id });
    const handleShow = (e: React.MouseEvent) => {
      // Both are needed to stop the default context menu and the propagation.
      e.preventDefault();
      e.stopPropagation();
      show({ event: e });
    };

    return (
      <div
        onContextMenu={handleShow}
        className="with-context-menu"
      >
        <Component
          {...(props as P)}
          contextMenuId={id}
        />
      </div>
    );
  };
}
