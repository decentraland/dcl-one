import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { useConnectionStatus } from '/@/hooks/useConnectionStatus';
import { ConnectionStatus } from '/@/lib/connection';
import { flatten } from '/@/modules/store/translation/flatten';
import { en } from '/@/modules/store/translation/locales';
import { setCurrentLocale } from '/@/modules/store/translation/utils';

import { ConnectionModal } from './ConnectionModal';

vi.mock('/@/hooks/useConnectionStatus', () => ({ useConnectionStatus: vi.fn() }));

describe('ConnectionModal', () => {
  beforeAll(() => setCurrentLocale('en', flatten(en)));
  afterEach(cleanup);

  describe('when a retry is checking the connection', () => {
    it('should name the button by its text alone, with a spinner in the text colour', () => {
      vi.mocked(useConnectionStatus).mockReturnValue({
        status: ConnectionStatus.OFFLINE,
        checkNow: () => new Promise(() => {}),
      } as never);
      render(
        <ConnectionModal
          open
          onClose={vi.fn()}
        />,
      );

      fireEvent.click(screen.getByRole('button', { name: en.connection.offline.retry }));

      const button = screen.getByRole('button', { name: en.connection.offline.checking });
      const spinner = button.querySelector<HTMLElement>('.spinner');
      expect(spinner?.style.getPropertyValue('--spinner-arc')).toBe('currentColor');
    });
  });
});
