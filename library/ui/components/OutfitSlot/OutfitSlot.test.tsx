import '@testing-library/jest-dom/vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { OutfitSlot } from './OutfitSlot'

const labels = { save: 'Save outfit in slot 2', preview: 'Outfit 2', delete: 'Delete Outfit 2', busy: 'Saving outfit 2' }

describe('OutfitSlot', () => {
  describe('when it is empty', () => {
    it('is one button that saves', () => {
      const onSave = vi.fn()
      render(<OutfitSlot state="empty" labels={labels} onSave={onSave} />)
      fireEvent.click(screen.getByRole('button', { name: 'Save outfit in slot 2' }))
      expect(onSave).toHaveBeenCalledOnce()
    })

    it('answers nothing while another slot is busy', () => {
      render(<OutfitSlot state="empty" labels={labels} inert />)
      expect(screen.getByRole('button', { name: 'Save outfit in slot 2' })).toBeDisabled()
    })
  })

  describe('when it is busy', () => {
    it('is a busy group named by the host', () => {
      render(<OutfitSlot state="busy" labels={labels} />)
      expect(screen.getByRole('group', { name: 'Saving outfit 2' })).toHaveAttribute('aria-busy', 'true')
    })
  })

  describe('when it holds an outfit', () => {
    it('shows, deletes and equips it with three separate buttons', () => {
      const onPreview = vi.fn()
      const onDelete = vi.fn()
      const onEquip = vi.fn()
      render(<OutfitSlot state="outfit" labels={labels} picture="outfit.png" equipSound="equip" onPreview={onPreview} onDelete={onDelete} onEquip={onEquip} />)
      fireEvent.click(screen.getByRole('button', { name: 'Outfit 2' }))
      fireEvent.click(screen.getByRole('button', { name: 'Delete Outfit 2' }))
      fireEvent.click(screen.getByRole('button', { name: 'EQUIP' }))
      expect([onPreview, onDelete, onEquip].map((fn) => fn.mock.calls.length)).toEqual([1, 1, 1])
      expect(screen.getByRole('button', { name: 'EQUIP' })).toHaveAttribute('data-ui-sound', 'equip')
    })

    it('spins EQUIP and answers nothing while the avatar puts it on', () => {
      const onEquip = vi.fn()
      render(<OutfitSlot state="outfit" labels={labels} equipping onEquip={onEquip} />)
      const equip = screen.getByRole('button', { name: 'EQUIP' })
      expect(equip).toHaveAttribute('aria-busy', 'true')
      fireEvent.click(equip)
      expect(onEquip).not.toHaveBeenCalled()
      expect(screen.getByRole('button', { name: 'Outfit 2' })).toBeDisabled()
      expect(screen.getByRole('button', { name: 'Delete Outfit 2' })).toHaveAttribute('aria-disabled', 'true')
    })
  })
})
