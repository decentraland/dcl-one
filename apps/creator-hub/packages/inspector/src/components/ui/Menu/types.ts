import type React from 'react';

export type MenuProps = React.HTMLAttributes<HTMLDivElement> & {
  /** Stays above the rows while they scroll, such as a SearchField. */
  header?: React.ReactNode;
};

export type MenuItemProps = Omit<React.HTMLAttributes<HTMLDivElement>, 'children'> & {
  /** A row to pick, a caption over a group of rows, or a line between groups. */
  type?: 'option' | 'section-title' | 'divider';
  label?: React.ReactNode;
  /** A 16px icon before the label. */
  icon?: React.ReactNode;
  /** A check before the label when true, its empty slot when false; replaces `icon`. */
  checked?: boolean;
  /** After the label, such as a chevron or a switch. */
  trailing?: React.ReactNode;
  tone?: 'default' | 'destructive';
  /** Highlighted as under the pointer, for a row a keyboard or a hover made current. */
  active?: boolean;
  disabled?: boolean;
};
