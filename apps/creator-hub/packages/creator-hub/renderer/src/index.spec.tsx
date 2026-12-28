import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ render: vi.fn() }));

vi.mock('react-dom/client', () => ({ createRoot: () => ({ render: mocks.render }) }));

// happy-dom ignores history.replaceState.
function setSearch(search: string) {
  (window as unknown as { happyDOM: { setURL(url: string): void } }).happyDOM.setURL(
    `http://localhost:3000/${search}`,
  );
}

/** Loads the renderer entry the way a window does, and returns the preload calls it made. */
async function boot(search: string) {
  setSearch(search);
  vi.resetModules();
  const { editor, settings } = await import('#preload');
  await import('./index');
  return { editor, settings };
}

describe('when a window loads the renderer', () => {
  let preload: Awaited<ReturnType<typeof boot>>;

  beforeEach(() => {
    // The main window also asks for the feature flags.
    vi.stubGlobal('fetch', () => new Promise(() => {}));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    setSearch('');
  });

  describe.each([
    ['AI chat', '?view=ai-chat&locale=en'],
    ['console', '?view=console&path=%2Fscene&locale=en'],
  ])('and it is the detached %s window', (_name, search) => {
    beforeEach(async () => {
      preload = await boot(search);
      // Time for any start up action to run: they wait for the version and the user id first.
      await new Promise(resolve => setTimeout(resolve, 50));
    }, 60_000);

    it('should render without running the start up actions', () => {
      expect(mocks.render).toHaveBeenCalledTimes(1);
      expect(preload.editor.startInspector).not.toHaveBeenCalled();
      expect(preload.editor.install).not.toHaveBeenCalled();
      expect(preload.settings.setupUpdaterEvents).not.toHaveBeenCalled();
      expect(preload.settings.checkForUpdates).not.toHaveBeenCalled();
    });
  });

  describe('and it is the main window', () => {
    beforeEach(async () => {
      preload = await boot('');
    }, 60_000);

    it('should run the start up actions once', async () => {
      await vi.waitFor(() => {
        expect(mocks.render).toHaveBeenCalledTimes(1);
        expect(preload.editor.startInspector).toHaveBeenCalledTimes(1);
        expect(preload.editor.install).toHaveBeenCalledTimes(1);
        expect(preload.settings.setupUpdaterEvents).toHaveBeenCalledTimes(1);
        expect(preload.settings.checkForUpdates).toHaveBeenCalledTimes(1);
      });
    });
  });
});
