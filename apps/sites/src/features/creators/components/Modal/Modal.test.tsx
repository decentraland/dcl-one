// @vitest-environment jsdom
import '@/data/lib/creators/test/setup'
import { describe, it, expect, vi } from 'vitest'
import type { ReactNode } from 'react'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { TranslationProvider } from '@/data/lib/creators/intl'
import { track } from '@/data/lib/creators/analytics'
import { Modal, ModalFooter } from './Modal'

vi.mock('@/data/lib/creators/analytics', () => ({ track: vi.fn() }))

const wrapper = ({ children }: { children: ReactNode }) => <TranslationProvider>{children}</TranslationProvider>

function renderModal(props: Partial<React.ComponentProps<typeof Modal>> = {}) {
  const onClose = vi.fn()
  const view = render(
    <Modal title="Test Modal" onClose={onClose} {...props}>
      <p>Body</p>
    </Modal>,
    { wrapper }
  )
  return { onClose, view }
}

describe('Modal', () => {
  it('reports the dialog opening and closing under its name', () => {
    const { view } = renderModal({ testId: 'publish-collection-modal' })
    expect(track).toHaveBeenCalledWith('bd_modal_opened', { name: 'publish-collection-modal' })

    view.unmount()
    expect(track).toHaveBeenCalledWith('bd_modal_closed', { name: 'publish-collection-modal' })
  })

  it('renders the title, body and an accessible dialog', () => {
    renderModal()
    expect(screen.getByRole('dialog', { name: 'Test Modal' })).toBeInTheDocument()
    expect(screen.getByText('Body')).toBeInTheDocument()
  })

  it('closes from the ✕ button, Escape and the scrim, but not from inside the dialog', async () => {
    const { onClose } = renderModal()
    await userEvent.click(screen.getByText('Body'))
    expect(onClose).not.toHaveBeenCalled()

    await userEvent.click(screen.getByTestId('modal-close'))
    await userEvent.keyboard('{Escape}')
    await userEvent.click(screen.getByTestId('modal-scrim'))
    expect(onClose).toHaveBeenCalledTimes(3)
  })

  it('ignores every close affordance while closeDisabled', async () => {
    const { onClose } = renderModal({ closeDisabled: true })
    await userEvent.keyboard('{Escape}')
    await userEvent.click(screen.getByTestId('modal-scrim'))
    expect(screen.getByTestId('modal-close')).toBeDisabled()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('hides the ✕ with hideTitle unless showClose asks for it', async () => {
    const { view } = renderModal({ hideTitle: true })
    expect(screen.queryByTestId('modal-close')).not.toBeInTheDocument()
    view.unmount()

    const { onClose } = renderModal({ hideTitle: true, showClose: true })
    await userEvent.click(screen.getByTestId('modal-close'))
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('locks page scroll while open and restores it on unmount', () => {
    const { view } = renderModal()
    expect(document.documentElement.style.overflow).toBe('hidden')
    view.unmount()
    expect(document.documentElement.style.overflow).toBe('')
  })

  it('lets only the topmost stacked modal trap Tab and handle Escape', async () => {
    const parent = renderModal()
    const closeChild = vi.fn()
    const child = render(
      <Modal title="Stacked" onClose={closeChild} testId="child">
        <button type="button">One</button>
        <button type="button">Two</button>
      </Modal>,
      { wrapper }
    )

    await userEvent.tab()
    expect(screen.getByTestId('child-close')).toHaveFocus()
    await userEvent.tab()
    expect(screen.getByRole('button', { name: 'One' })).toHaveFocus()
    await userEvent.tab()
    expect(screen.getByRole('button', { name: 'Two' })).toHaveFocus()
    // Wraps inside the child instead of being pulled back by the parent's trap.
    await userEvent.tab()
    expect(screen.getByTestId('child-close')).toHaveFocus()

    await userEvent.keyboard('{Escape}')
    expect(closeChild).toHaveBeenCalledTimes(1)
    expect(parent.onClose).not.toHaveBeenCalled()

    child.unmount()
    await userEvent.keyboard('{Escape}')
    expect(parent.onClose).toHaveBeenCalledTimes(1)
  })

  it('gives keyboard ownership to a modal nested inside another in the same tree', async () => {
    const closeParent = vi.fn()
    const closeChild = vi.fn()
    render(
      <Modal title="Parent" onClose={closeParent}>
        <button type="button">Parent action</button>
        <Modal title="Child" onClose={closeChild} testId="child">
          <button type="button">One</button>
        </Modal>
      </Modal>,
      { wrapper }
    )

    await userEvent.tab()
    expect(screen.getByTestId('child-close')).toHaveFocus()
    await userEvent.tab()
    expect(screen.getByRole('button', { name: 'One' })).toHaveFocus()
    await userEvent.tab()
    expect(screen.getByTestId('child-close')).toHaveFocus()

    await userEvent.keyboard('{Escape}')
    expect(closeChild).toHaveBeenCalledTimes(1)
    expect(closeParent).not.toHaveBeenCalled()
  })

  it('keeps the page scroll unlocked only after every stacked modal is gone', () => {
    const first = renderModal()
    const second = render(
      <Modal title="Stacked" onClose={vi.fn()}>
        <p>Stacked body</p>
      </Modal>,
      { wrapper }
    )
    expect(document.documentElement.style.overflow).toBe('hidden')

    // Closing in either order must not leave the page locked.
    first.view.unmount()
    expect(document.documentElement.style.overflow).toBe('hidden')
    second.unmount()
    expect(document.documentElement.style.overflow).toBe('')
  })

  it('puts a wizard on the stepper surface, with its steps above the body and its footer in the body', () => {
    render(
      <Modal title="Wizard" onClose={vi.fn()} steps={<span>Step 1 of 2</span>}>
        <p>Body</p>
        <ModalFooter data-testid="wizard-footer">
          <button type="button">Next</button>
        </ModalFooter>
      </Modal>,
      { wrapper }
    )
    const dialog = screen.getByRole('dialog', { name: 'Wizard' })
    expect(dialog).toHaveAttribute('data-steps')
    expect(screen.getByText('Step 1 of 2').compareDocumentPosition(screen.getByText('Body'))).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING
    )
    expect(screen.getByTestId('wizard-footer')).toContainElement(screen.getByRole('button', { name: 'Next' }))
  })

  it('keeps a dialog without steps off the stepper surface', () => {
    renderModal()
    expect(screen.getByRole('dialog', { name: 'Test Modal' })).not.toHaveAttribute('data-steps')
  })

  it('scrolls the body back to the top when the step changes', () => {
    const { view } = renderModal({ steps: <span />, stepKey: 1 })
    const body = screen.getByText('Body').parentElement!
    body.scrollTop = 200
    view.rerender(
      <Modal title="Test Modal" onClose={vi.fn()} steps={<span />} stepKey={1}>
        <p>Body</p>
      </Modal>
    )
    expect(body.scrollTop).toBe(200)
    view.rerender(
      <Modal title="Test Modal" onClose={vi.fn()} steps={<span />} stepKey={2}>
        <p>Body</p>
      </Modal>
    )
    expect(body.scrollTop).toBe(0)
  })
})
