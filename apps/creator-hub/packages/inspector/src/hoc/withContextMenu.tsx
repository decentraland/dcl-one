import { useId, useState } from 'react';
import { flushSync } from 'react-dom';
import { useContextMenu } from 'react-contexify';

export type ContextMenuProps<T> = T & {
  contextMenuId: string;
  /**
   * Whether the menu was opened before, or is about to be. A long list can leave the menus of all
   * its other rows out, which take longer to make than the rows.
   */
  hasOpenedContextMenu: boolean;
};

/**
 * This can be used to wrap a component with a higher order component that will initialize a Context Menu
 * @param Component
 * @returns
 */
export function withContextMenu<P extends object>(
  Component: React.ComponentType<ContextMenuProps<P>>,
): React.FC<Omit<P, 'contextMenuId' | 'hasOpenedContextMenu'>> {
  return ({ ...props }) => {
    const id = useId();
    const { show } = useContextMenu({ id: id });
    const [hasOpened, setHasOpened] = useState(false);
    const handleShow = (e: React.MouseEvent) => {
      // both (prenventDefault and stopPropagation) are needed to avoid showing the default
      // context menu on browsers/vscode & stop event propagation...
      e.preventDefault();
      e.stopPropagation();
      // The menu has to be there to be shown.
      flushSync(() => setHasOpened(true));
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
          hasOpenedContextMenu={hasOpened}
        />
      </div>
    );
  };
}
