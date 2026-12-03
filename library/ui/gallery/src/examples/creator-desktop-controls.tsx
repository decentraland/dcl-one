import type { MouseEvent } from 'react'
import { useState } from 'react'
import {
  Button,
  CreatorTextField,
  Menu,
  MenuItem,
  MenuSeparator,
  Select,
  SelectOption
} from '@dcl/one-ui'
import type { GalleryEntry } from '../registry'

function MenuExample() {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null)
  return (
    <>
      <Button
        aria-haspopup="menu"
        aria-expanded={anchor !== null}
        onClick={(event: MouseEvent<HTMLElement>) => setAnchor(anchor ? null : event.currentTarget)}
      >
        Project actions
      </Button>
      <Menu
        anchor={anchor}
        open={anchor !== null}
        aria-label="Project actions"
        closeOnSelect
        onClose={() => setAnchor(null)}
      >
        <MenuItem>Duplicate</MenuItem>
        <MenuItem disabled>Publish</MenuItem>
        <MenuSeparator />
        <MenuItem tone="danger">Delete</MenuItem>
      </Menu>
    </>
  )
}

function SelectExample() {
  const [value, setValue] = useState('browser')
  return (
    <Select name="preview-mode" aria-label="Preview mode" value={value} onChange={setValue}>
      <SelectOption value="browser">Browser</SelectOption>
      <SelectOption value="desktop">Desktop</SelectOption>
      <SelectOption value="multiplayer" disabled>
        Multiplayer
      </SelectOption>
    </Select>
  )
}

export const creatorDesktopControlEntries: GalleryEntry[] = [
  {
    name: 'CreatorTextField',
    group: 'Forms',
    summary: 'A desktop field with optional labels, helper text, adornments and multiline input.',
    components: ['CreatorTextField'],
    minHeight: 160,
    examples: [
      {
        id: 'scene-title',
        title: 'Scene title',
        render: () => (
          <CreatorTextField
            label="Scene name"
            defaultValue="Plaza"
            helperText="Choose a name for the scene."
          />
        )
      }
    ]
  },
  {
    name: 'Menu',
    group: 'Navigation',
    summary: 'Commands with custom row content, active item focus and dismissal callbacks.',
    components: ['Menu', 'MenuItem', 'MenuSeparator'],
    minHeight: 240,
    examples: [
      { id: 'project-actions', title: 'Project actions', render: () => <MenuExample /> },
      {
        id: 'menu-rows',
        title: 'Command rows',
        render: () => (
          <div role="menu" aria-label="Command rows">
            <MenuItem>Duplicate</MenuItem>
            <MenuSeparator />
            <MenuItem tone="danger">Delete</MenuItem>
          </div>
        )
      }
    ]
  },
  {
    name: 'Select',
    group: 'Forms',
    summary: 'A select with custom options and a portal positioned at the trigger.',
    components: ['Select'],
    minHeight: 200,
    examples: [{ id: 'preview-mode', title: 'Preview mode', render: () => <SelectExample /> }]
  }
]
