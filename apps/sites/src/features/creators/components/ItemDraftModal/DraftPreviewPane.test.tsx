// @vitest-environment jsdom
import '@/data/lib/creators/test/setup'
import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import { ItemType } from '@/data/lib/creators/items'
import type { PreviewDraft } from '@/data/lib/creators/draftPreview'
import { TranslationProvider } from '@/data/lib/creators/intl'
import es from '@/data/lib/creators/intl/es.json'
import { ownMessage, ValidationSeverity } from '@/data/lib/creators/validation'
import { DraftPreviewPane } from './DraftPreviewPane'

vi.mock('../../hooks/useThumbnailValidation', () => ({ useThumbnailValidation: () => ({ data: undefined }) }))

const draft: PreviewDraft = {
  id: 'draft-1',
  type: ItemType.EMOTE,
  contents: {},
  model: 'wave.glb',
  category: null,
  rarity: 'epic',
  isSmart: false,
  requiredPermissions: [],
  metrics: { sequences: 1, duration: 2.5, frames: 75, fps: 29.97 } as PreviewDraft['metrics'],
  thumbnail: null,
  isAutoThumbnail: false,
  autoThumbnailCategory: null,
  validationIssues: [
    { code: 'model', severity: ValidationSeverity.WARNING, ...ownMessage('item_editor.validation.check_crashed') }
  ]
}

describe('DraftPreviewPane', () => {
  it('shows its own warnings and the emote metrics in the language of the page', async () => {
    render(
      <TranslationProvider locale="es">
        <DraftPreviewPane draft={draft} onOpenThumbnail={() => {}} />
      </TranslationProvider>
    )
    expect(await screen.findByText(es.item_editor.validation.check_crashed)).toBeInTheDocument()
    expect(screen.getByText('2,5 segundos')).toBeInTheDocument()
    expect(screen.getByText('30 fps')).toBeInTheDocument()
  })
})
