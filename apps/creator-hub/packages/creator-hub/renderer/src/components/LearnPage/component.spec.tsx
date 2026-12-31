import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { flatten } from '/@/modules/store/translation/flatten';
import { en } from '/@/modules/store/translation/locales';
import { setCurrentLocale } from '/@/modules/store/translation/utils';
import { tutorials } from '/@/modules/tutorials';

import { LearnPage } from '.';

vi.mock('../Navbar', async importOriginal => ({
  ...(await importOriginal<object>()),
  Navbar: () => null,
}));

function renderPage() {
  render(
    <MemoryRouter initialEntries={['/learn']}>
      <Routes>
        <Route
          path="/learn"
          element={<LearnPage />}
        />
        <Route
          path="/learn/videos"
          element={<p>all videos</p>}
        />
        <Route
          path="/learn/docs"
          element={<p>all docs</p>}
        />
      </Routes>
    </MemoryRouter>,
  );
}

const seeAll = () => fireEvent.click(screen.getByRole('button', { name: /^See all/i }));

describe('LearnPage', () => {
  beforeAll(() => {
    setCurrentLocale('en', flatten(en));
  });

  afterEach(cleanup);

  it('should open on the videos, with the documentation hidden', () => {
    renderPage();
    expect(screen.getByTestId('learn-tab-videos').getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByText(tutorials[0].title)).toBeTruthy();
    expect(screen.queryByText('About SDK')).toBeNull();
  });

  it('should show the documentation and the other links in its tab', () => {
    renderPage();
    fireEvent.click(screen.getByTestId('learn-tab-docs'));
    expect(screen.getByText('About SDK')).toBeTruthy();
    expect(screen.getByText('Open Protocol Docs')).toBeTruthy();
    expect(screen.queryByText(tutorials[0].title)).toBeNull();
  });

  it('should open the full list of the tab on show', () => {
    renderPage();
    seeAll();
    expect(screen.getByText('all videos')).toBeTruthy();
    cleanup();

    renderPage();
    fireEvent.click(screen.getByTestId('learn-tab-docs'));
    seeAll();
    expect(screen.getByText('all docs')).toBeTruthy();
  });
});
