import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { flatten } from '/@/modules/store/translation/flatten';
import { en } from '/@/modules/store/translation/locales';
import { setCurrentLocale } from '/@/modules/store/translation/utils';

import { expectFocusTrap, pressBackdrop, pressEscape } from '../../../tests/utils/modalContract';
import { Modal, type ModalProps } from '.';

function renderModal(props: Partial<ModalProps> = {}) {
  render(
    <Modal
      open
      title="Rename scene"
      actions={<button type="button">Confirm</button>}
      {...props}
    >
      <p>Content</p>
    </Modal>,
  );
}

const titleBar = () => screen.queryByRole('banner') ?? document.querySelector('header');

describe('Modal', () => {
  beforeAll(() => setCurrentLocale('en', flatten(en)));
  afterEach(cleanup);

  it('should be a dialog named by its title that keeps focus', () => {
    renderModal();

    expect(screen.getByRole('dialog', { name: 'Rename scene' })).toBeTruthy();
    expectFocusTrap();
  });

  describe('when the user can close it', () => {
    it('should show the title and the close button in a title bar', () => {
      renderModal({ onClose: vi.fn() });

      const bar = within(titleBar()!);
      expect(bar.getByRole('heading', { name: 'Rename scene' })).toBeTruthy();
      expect(bar.getByRole('button', { name: 'Close' })).toBeTruthy();
    });

    it('should give the reason for Escape and the backdrop, and none for the button', () => {
      const onClose = vi.fn();
      renderModal({ onClose });

      fireEvent.click(screen.getByRole('button', { name: 'Close' }));
      pressEscape();
      pressBackdrop();

      expect(onClose.mock.calls.map(([, reason]) => reason)).toEqual([
        undefined,
        'escapeKeyDown',
        'backdropClick',
      ]);
    });

    it('should still close on Escape without the close button', () => {
      const onClose = vi.fn();
      renderModal({ onClose, hideClose: true });

      expect(screen.queryByRole('button', { name: 'Close' })).toBeNull();
      pressEscape();

      expect(onClose).toHaveBeenCalledTimes(1);
    });
  });

  describe('when only its actions leave it', () => {
    it('should have no title bar and show the title once', () => {
      renderModal();

      expect(titleBar()).toBeNull();
      expect(screen.getAllByRole('heading', { name: 'Rename scene' })).toHaveLength(1);
    });
  });
});
