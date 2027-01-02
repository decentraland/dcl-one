import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { flatten } from '/@/modules/store/translation/flatten';
import { en } from '/@/modules/store/translation/locales';
import { setCurrentLocale } from '/@/modules/store/translation/utils';
import { CLAIM_NAME_URL, CREATE_EVENT_URL } from '/@/modules/utils';

const mocks = vi.hoisted(() => ({ openExternal: vi.fn() }));

vi.mock('#preload', () => ({
  env: { getEnv: () => 'dev' },
  misc: { openExternal: mocks.openExternal },
}));
vi.mock('../Navbar', () => ({ Navbar: () => null, NavbarItem: { MORE: 'more' } }));

import { MorePage } from '.';

describe('MorePage', () => {
  beforeAll(() => {
    setCurrentLocale('en', flatten(en));
  });

  afterEach(() => {
    cleanup();
    mocks.openExternal.mockReset();
  });

  it.each([
    ['Create Event', CREATE_EVENT_URL],
    ['Create Collections', 'https://decentraland.org/create/collections'],
    ['Claim NAMEs', CLAIM_NAME_URL],
    ['Manage LAND', expect.stringMatching(/\/land$/)],
  ])('should open the page behind "%s"', (title, url) => {
    render(
      <MemoryRouter>
        <MorePage />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByText(title));
    expect(mocks.openExternal).toHaveBeenCalledExactlyOnceWith(url);
  });
});
