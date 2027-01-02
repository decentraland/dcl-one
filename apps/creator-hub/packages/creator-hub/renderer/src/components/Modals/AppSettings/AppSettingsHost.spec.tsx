import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Provider } from 'react-redux';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { settings as preload } from '#preload';
import { store } from '#store';
import { RemountOnLocaleChange, TranslationProvider } from '/@/components/TranslationProvider';
import { actions } from '/@/modules/store/settings';
import { actions as workspaceActions } from '/@/modules/store/workspace';

import { AppSettingsHost } from '.';

vi.mock('/@/hooks/useAuth', () => ({
  useAuth: () => ({ isSignedIn: false, isSigningIn: false, signIn: vi.fn(), wallet: undefined }),
}));

function renderAt(pathname: string) {
  vi.spyOn(preload, 'updateAppSettings').mockResolvedValue(undefined);
  vi.spyOn(preload, 'isCustomScenesPath').mockResolvedValue(false);
  vi.spyOn(preload, 'getEditors').mockResolvedValue([]);
  render(
    <Provider store={store}>
      <TranslationProvider>
        <MemoryRouter initialEntries={[pathname]}>
          <RemountOnLocaleChange>
            <p>page</p>
          </RemountOnLocaleChange>
          <AppSettingsHost />
        </MemoryRouter>
      </TranslationProvider>
    </Provider>,
  );
  act(() => void store.dispatch(actions.setOpenAppSettingsModal(true)));
}

describe('AppSettingsHost', () => {
  afterEach(async () => {
    act(() => void store.dispatch(actions.setOpenAppSettingsModal(false)));
    await act(
      async () => void (await store.dispatch(workspaceActions.updateSettings({ language: 'en' }))),
    );
    vi.restoreAllMocks();
  });

  it('should translate the open dialog and keep the focus on the language', async () => {
    renderAt('/home');
    const select = await screen.findByRole('combobox', { name: 'Language' });
    select.focus();

    fireEvent.click(select);
    fireEvent.click(screen.getByRole('option', { name: 'Español' }));

    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Idioma' })).toBe(select));
    expect(document.activeElement).toBe(select);
    expect(screen.getByRole('tab', { name: 'ESCENAS' })).toBeTruthy();
  });

  it('should keep the last choice when a setting is switched back before it is saved', async () => {
    renderAt('/home');
    await act(
      async () =>
        void (await store.dispatch(
          workspaceActions.updateSettings({ experimentalTerrain: false }),
        )),
    );
    fireEvent.click(await screen.findByRole('tab', { name: 'EXPERIMENTAL' }));
    const save = vi.mocked(preload.updateAppSettings).mockClear();
    // The preload writes one change after another.
    const finish: (() => void)[] = [];
    save.mockImplementation(() => new Promise(resolve => finish.push(resolve)));
    const terrain = screen.getByRole('switch', { name: /terrain/i });

    fireEvent.click(terrain);
    fireEvent.click(terrain);
    await act(async () => finish[0]());
    await act(async () => finish[1]());
    save.mockResolvedValue(undefined);

    expect(save.mock.calls.map(([changes]) => changes)).toEqual([
      { experimentalTerrain: true },
      { experimentalTerrain: false },
    ]);
    expect(store.getState().workspace.settings.experimentalTerrain).toBe(false);
  });

  it('should open on About for a check for updates', async () => {
    renderAt('/home');
    act(() => void store.dispatch(actions.openAppSettingsToCheckForUpdates()));

    const about = await screen.findByRole('tab', { name: 'ABOUT' });
    await waitFor(() => expect(about.getAttribute('aria-selected')).toBe('true'));
  });

  it.each(['/editor', '/sign-in'])('should stay closed at %s, which has no navbar', pathname => {
    renderAt(pathname);

    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
