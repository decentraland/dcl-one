import { Provider } from 'react-redux';
import { fireEvent, render, screen } from '@testing-library/react';
import { beforeAll, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import { en } from '/@/modules/store/translation/locales';
import { flatten } from '/@/modules/store/translation/flatten';
import { setCurrentLocale } from '/@/modules/store/translation/utils';

import { createTestStore } from '../../../../tests/utils/testStore';
import { UpdateAvailableModal } from './component';

const REQUIRED_NOTICE =
  'This update includes important fixes and is required. Creator Hub will restart after the update.';

describe('UpdateAvailableModal', () => {
  let onClose: Mock<() => void>;

  beforeAll(() => {
    setCurrentLocale('en', flatten(en));
  });

  beforeEach(() => {
    onClose = vi.fn<() => void>();
  });

  const renderModal = (required: boolean) =>
    render(
      <Provider store={createTestStore()}>
        <UpdateAvailableModal
          open
          required={required}
          onClose={onClose}
          version="1.2.3"
        />
      </Provider>,
    );

  describe('when the release requires the update', () => {
    beforeEach(() => {
      renderModal(true);
    });

    it('should offer no way to dismiss it', () => {
      expect(screen.queryByRole('button', { name: 'Close' })).toBeNull();
    });

    it('should stay open on Escape', () => {
      fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
      expect(onClose).not.toHaveBeenCalled();
      expect(screen.getByRole('button', { name: 'Install now' })).toBeDefined();
    });

    it('should say the update is required and the app will restart', () => {
      expect(screen.getByText(REQUIRED_NOTICE)).toBeDefined();
    });
  });

  describe('when the update is optional', () => {
    beforeEach(() => {
      renderModal(false);
    });

    it('should dismiss on the close button', () => {
      fireEvent.click(screen.getByRole('button', { name: 'Close' }));
      expect(onClose).toHaveBeenCalled();
    });

    it('should say the app will restart after the update', () => {
      expect(screen.getByText('Creator Hub will auto-restart after the update.')).toBeDefined();
    });
  });
});
