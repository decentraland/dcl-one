import React from 'react';

import {
  EditorNodeTypeButton,
  EditorNodeTypeContainer,
  EditorNodeTypeDropdown,
  EditorNodeTypeFullScreen,
  EditorNodeTypeImage,
  EditorNodeTypeInput,
  EditorNodeTypeLabel,
} from '@dcl/one-ui';

import type { UINodeType, WidgetKind, WidgetPreset } from './tree-model';

import { t } from '../../../lib/i18n';

/** The design's editor/node-type-* glyphs, sized to the surrounding text. */
const NODE_ICON = { size: '1em', 'aria-hidden': true } as const;

export interface WidgetDef {
  id: string;
  type: UINodeType;
  /** What `classifyNode` calls a node made from this widget; its icon is found by it. */
  kind: WidgetKind;
  label: string;
  icon: JSX.Element;
  keywords?: string[];
  preset?: WidgetPreset;
}

export interface WidgetCategory {
  category: string;
  items: WidgetDef[];
}

/** Single source of truth for the widget set (palette, tree icons, add menu). */
export const WIDGET_CATALOG: WidgetCategory[] = [
  {
    category: t('Containers'),
    items: [
      {
        id: 'fullscreen',
        type: 'UiEntity',
        kind: 'Container',
        label: t('Full Screen'),
        icon: <EditorNodeTypeFullScreen {...NODE_ICON} />,
        preset: 'fullscreen',
        keywords: ['root', 'wrapper', 'stretch', 'fill', 'screen', 'full'],
      },
      {
        id: 'UiEntity',
        type: 'UiEntity',
        kind: 'Container',
        label: t('Container'),
        icon: <EditorNodeTypeContainer {...NODE_ICON} />,
        keywords: ['box', 'panel', 'div', 'group', 'layout', 'flex'],
      },
      {
        id: 'image',
        type: 'UiEntity',
        kind: 'Image',
        label: t('Image'),
        icon: <EditorNodeTypeImage {...NODE_ICON} />,
        preset: 'image',
        keywords: ['picture', 'texture', 'sprite', 'photo'],
      },
    ],
  },
  {
    category: t('Text'),
    items: [
      {
        id: 'Label',
        type: 'Label',
        kind: 'Label',
        label: t('Label'),
        icon: <EditorNodeTypeLabel {...NODE_ICON} />,
        keywords: ['text', 'caption', 'title'],
      },
      {
        id: 'Button',
        type: 'Button',
        kind: 'Button',
        label: t('Button'),
        icon: <EditorNodeTypeButton {...NODE_ICON} />,
        keywords: ['click', 'action', 'cta'],
      },
    ],
  },
  {
    category: t('Input'),
    items: [
      {
        id: 'Input',
        type: 'Input',
        kind: 'Input',
        label: t('Input'),
        icon: <EditorNodeTypeInput {...NODE_ICON} />,
        keywords: ['text field', 'form', 'entry'],
      },
      {
        id: 'Dropdown',
        type: 'Dropdown',
        kind: 'Dropdown',
        label: t('Dropdown'),
        icon: <EditorNodeTypeDropdown {...NODE_ICON} />,
        keywords: ['select', 'combo', 'options'],
      },
    ],
  },
];

/** Flat list of all widgets, derived from the catalog. */
export const WIDGET_LIST: WidgetDef[] = WIDGET_CATALOG.flatMap(c => c.items);

/** The icon of each kind of node: the one of the plain widget, not of a preset of the same kind. */
export const WIDGET_ICONS = Object.fromEntries(
  WIDGET_LIST.filter(w => w.id !== 'fullscreen').map(w => [w.kind, w.icon]),
) as Record<WidgetKind, JSX.Element>;
