import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

import CleanAssets, { getCodeNote, withPathBreaks } from './CleanAssets';
import type { AssetFile } from './types';

vi.mock('../../redux/hooks', () => ({ useAppDispatch: () => vi.fn() }));
vi.mock('../../hooks/useSnackbar', () => ({ useSnackbar: () => ({ pushNotification: vi.fn() }) }));

const assets: AssetFile[] = [
  { path: 'assets/unused.png', size: 1, unused: true },
  { path: 'assets/in-code.png', size: 1, unused: false, usedByCode: true },
  { path: 'assets/in-scene.glb', size: 1, unused: false },
];

function renderModal(
  selected: string[],
  codeScanned = true,
  overrides: {
    assets?: AssetFile[];
    isScanning?: boolean;
    scanFailed?: boolean;
    onClose?: () => void;
  } = {},
) {
  render(
    <CleanAssets
      isOpen
      assets={overrides.assets ?? assets}
      codeScanned={codeScanned}
      isScanning={overrides.isScanning ?? false}
      scanFailed={overrides.scanFailed}
      selectedAssets={new Set(selected)}
      onClose={overrides.onClose ?? vi.fn()}
      onScan={vi.fn()}
      onSelect={vi.fn()}
      onSelectAll={vi.fn()}
    />,
  );
}

describe('CleanAssets', () => {
  describe('when only unused files are ticked', () => {
    it('should show no in-use warning and say that named files are kept', () => {
      renderModal(['assets/unused.png']);
      expect(screen.queryByTitle(/uses this file/)).toBeNull();
      expect(screen.getByText(/Files that your code names are kept\./)).toBeTruthy();
    });
  });

  describe('when a file the code names is ticked', () => {
    it('should warn on that row and change the note', () => {
      renderModal(['assets/in-code.png']);
      expect(screen.getByTitle('Your code uses this file')).toBeTruthy();
      expect(screen.getByText(/At least one of the files you marked for deletion/)).toBeTruthy();
      expect(screen.queryByText(/Files that your code names are kept\./)).toBeNull();
    });
  });

  describe('when a file the scene uses is ticked', () => {
    it('should warn on that row', () => {
      renderModal(['assets/in-scene.glb']);
      expect(screen.getByTitle('Your scene uses this file')).toBeTruthy();
    });
  });

  describe('when a file the scene uses is ticked and Remove selected is pressed', () => {
    it('should ask for confirmation with Back and Remove', () => {
      renderModal(['assets/in-scene.glb']);
      fireEvent.click(screen.getByRole('button', { name: /Remove selected/ }));
      expect(screen.getByText('Remove selected?')).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Back' })).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Remove' })).toBeTruthy();
    });
  });

  describe('when the scene is being scanned', () => {
    it('should show the scanning status and disable both actions', () => {
      renderModal([], true, { isScanning: true });
      expect(screen.getByText('Scanning scene assets…')).toBeTruthy();
      expect(screen.queryByText('assets/unused.png')).toBeNull();
      expect(
        (screen.getByRole('button', { name: 'Scan again' }) as HTMLButtonElement).disabled,
      ).toBe(true);
      expect(
        (screen.getByRole('button', { name: /Remove selected/ }) as HTMLButtonElement).disabled,
      ).toBe(true);
    });
  });

  describe('when no file is unused', () => {
    it('should show the empty state with an OK button that closes the modal', () => {
      const onClose = vi.fn();
      renderModal([], true, { assets: assets.filter(asset => !asset.unused), onClose });
      expect(screen.getByText('No unused assets')).toBeTruthy();
      expect(screen.queryByText('assets/in-scene.glb')).toBeNull();
      expect(screen.queryByRole('button', { name: /Remove selected/ })).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'OK' }));
      expect(onClose).toHaveBeenCalledTimes(1);
    });
  });

  describe('when the scan failed', () => {
    it('should say so instead of claiming that every file is in use', () => {
      renderModal([], false, { assets: [], scanFailed: true });
      expect(screen.getByRole('alert').textContent).toContain('Scan failed');
      expect(screen.queryByText('No unused assets')).toBeNull();
      expect(screen.queryByRole('button', { name: 'OK' })).toBeNull();
      expect(screen.getByRole('button', { name: 'Scan again' })).toHaveProperty('disabled', false);
      expect(screen.getByRole('button', { name: /Remove selected/ })).toHaveProperty(
        'disabled',
        true,
      );
    });
  });

  describe('when some files are ticked', () => {
    it('should show the select-all box as mixed', () => {
      renderModal(['assets/unused.png']);
      const selectAll = screen.getByRole('checkbox', { name: 'Select all files' });
      expect((selectAll as HTMLInputElement).indeterminate).toBe(true);
    });
  });

  describe('when the code was not scanned', () => {
    it('should not say that named files are kept', () => {
      renderModal(['assets/unused.png'], false);
      expect(screen.queryByText(/Files that your code names are kept\./)).toBeNull();
      expect(screen.getByText(/No scene code was read/)).toBeTruthy();
    });
  });
});

describe('getCodeNote', () => {
  it('should keep the unread-code caveat when an in-use file is ticked', () => {
    expect(getCodeNote(true, false)).toMatch(
      /used by your scene or its code\. No scene code was read/,
    );
  });
});

describe('withPathBreaks', () => {
  describe('when the path has folders', () => {
    it('should keep the text and allow a break after each slash', () => {
      const { container } = render(<span>{withPathBreaks('assets/models/tree.glb')}</span>);
      expect(container.textContent).toBe('assets/models/tree.glb');
      expect(container.querySelectorAll('wbr')).toHaveLength(2);
    });
  });
});
