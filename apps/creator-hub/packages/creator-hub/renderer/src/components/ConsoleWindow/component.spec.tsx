import { flatten } from '/@/modules/store/translation/flatten';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { en } from '/@/modules/store/translation/locales';
import { setCurrentLocale } from '/@/modules/store/translation/utils';
import { TestProviders } from '../../../tests/utils/TestProviders';

import { ConsoleWindow } from './component';

const mocks = vi.hoisted(() => ({
  pushLines: undefined as ((data: string | string[]) => void) | undefined,
  pushScene: undefined as ((output: { logs: string[]; newRun: boolean }) => void) | undefined,
}));

vi.mock('#preload', () => ({
  consoleWindow: {
    onConsoleMirrorState: () => ({ cleanup: () => {} }),
    onConsoleSceneLogs: (cb: (output: { logs: string[]; newRun: boolean }) => void) => {
      mocks.pushScene = cb;
      return { cleanup: () => {} };
    },
    closeConsoleWindow: vi.fn(),
  },
  editor: {
    attachSceneDebugger: async (_path: string, onLines: (data: string | string[]) => void) => {
      mocks.pushLines = onLines;
      return { cleanup: () => {} };
    },
  },
}));

vi.mock('#store', () => ({ useDispatch: () => vi.fn() }));

const ESC = String.fromCharCode(27);

describe('ConsoleWindow', () => {
  let container: HTMLElement;

  beforeEach(async () => {
    setCurrentLocale('en', flatten(en));
    // The window reads its scene path from its own URL; happy-dom ignores history.replaceState.
    (window as unknown as { happyDOM: { setURL(url: string): void } }).happyDOM.setURL(
      'http://localhost:3000/?path=/scene',
    );
    ({ container } = render(
      <TestProviders>
        <ConsoleWindow />
      </TestProviders>,
    ));
    await vi.waitFor(() => expect(mocks.pushLines).toBeDefined());
  });

  afterEach(() => {
    cleanup();
    mocks.pushLines = undefined;
  });

  describe('when a log line contains HTML markup', () => {
    const markup = '<img src=x onerror=alert(1)>';

    beforeEach(async () => {
      act(() => mocks.pushLines?.([`scene says ${markup}`, `${ESC}[31m${markup}${ESC}[0m`]));
      await screen.findByText(`scene says ${markup}`);
    });

    it('should render the markup as literal text', () => {
      expect(screen.getByText(markup)).toBeTruthy();
    });

    it('should not create any element from it', () => {
      expect(container.querySelector('img')).toBeNull();
    });
  });

  describe('when a log line carries colour codes', () => {
    beforeEach(async () => {
      act(() => mocks.pushLines?.(`${ESC}[31mred${ESC}[0m`));
      await screen.findByText('red');
    });

    it('should style the coloured text', () => {
      expect(screen.getByText('red').style.color).toBe('#cd3131');
    });
  });

  describe('when a scene played inside the editor logs', () => {
    beforeEach(async () => {
      act(() => mocks.pushLines?.('bundle saved'));
      act(() => mocks.pushScene?.({ logs: ['[Scene] first run'], newRun: true }));
      await screen.findByText('[Scene] first run');
    });

    it('should replace only the scene lines when a new run starts', async () => {
      act(() => mocks.pushScene?.({ logs: ['[Scene] second run'], newRun: true }));
      await screen.findByText('[Scene] second run');
      expect(screen.queryByText('[Scene] first run')).toBeNull();
      expect(screen.getByText('bundle saved')).toBeTruthy();
    });

    it('should keep the preview output when the scene logs past the cap', async () => {
      const logs = Array.from({ length: 1001 }, (_, i) => `[Scene] line ${i}`);
      act(() => mocks.pushScene?.({ logs, newRun: true }));
      await screen.findByText('[Scene] line 1000');
      expect(screen.queryByText('[Scene] line 0')).toBeNull();
      expect(screen.getByText('bundle saved')).toBeTruthy();
    });
  });

  describe('when the pointer is on a header button', () => {
    const TIP_WIDTH = 190;

    // The test DOM has no layout: put every trigger at the window's right edge.
    beforeEach(() => {
      vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (
        this: Element,
      ) {
        return this.getAttribute('role') === 'tooltip'
          ? new DOMRect(0, 0, TIP_WIDTH, 26)
          : new DOMRect(window.innerWidth - 28, 9, 18, 18);
      });
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it.each([en.editor.console.clear, en.editor.console.dock])(
      'should show the whole "%s" tooltip inside the window',
      label => {
        fireEvent.mouseEnter(screen.getByRole('button', { name: label }).parentElement!);

        const tip = screen.getByRole('tooltip');
        expect(tip.textContent).toBe(label);
        expect(tip.style.transform).toBe('none');
        expect(parseFloat(tip.style.left) + TIP_WIDTH).toBeLessThanOrEqual(window.innerWidth);
      },
    );
  });
});
