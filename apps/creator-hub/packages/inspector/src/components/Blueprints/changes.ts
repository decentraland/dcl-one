import type { ReactNode } from 'react';
import React from 'react';
import type { Entity } from '@dcl/ecs';

import type { Override } from '../../lib/sdk/blueprints';

/** Values of a copy that are not the blueprint's. */
export type Changes = { top: Entity; overrides: readonly Override[] };

const CHANGED = 'data-changed';

/** Tells a field, and the block around it, that its value was changed on this copy only. */
export const toChangedProps = (changes: Changes): object => ({
  [CHANGED]: JSON.stringify(changes),
});

/** What the fields in `children` were given by `toChangedProps`, without those that `isApart`. */
export function findChanges(
  children: ReactNode,
  isApart: (type: unknown) => boolean,
): Changes | null {
  const found = new Map<string, Override>();
  let top: Entity | undefined;
  const visit = (nodes: ReactNode) =>
    React.Children.forEach(nodes, node => {
      if (!React.isValidElement<{ [CHANGED]?: string; children?: ReactNode }>(node)) return;
      if (isApart(node.type)) return;
      const changed = node.props[CHANGED];
      if (changed) {
        const changes = JSON.parse(changed) as Changes;
        top = changes.top;
        for (const override of changes.overrides) found.set(JSON.stringify(override), override);
      }
      // What a component does with a function as its children is its own.
      if (typeof node.props.children !== 'function') visit(node.props.children);
    });
  visit(children);
  return top === undefined ? null : { top, overrides: [...found.values()] };
}
