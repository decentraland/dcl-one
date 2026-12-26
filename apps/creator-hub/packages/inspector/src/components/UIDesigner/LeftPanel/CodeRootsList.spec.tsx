import { describe, expect, it, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

import { CodeRootsList } from './CodeRootsList';

const mocks = vi.hoisted(() => ({
  removeRoot: vi.fn(),
  toggleTopLevel: vi.fn(),
  selectRootFile: vi.fn(),
  renameRoot: vi.fn(),
  roots: [] as { name: string; filename: string; topLevel: boolean }[],
  uiFiles: [] as { filename: string; label: string; editable: boolean; reason?: string }[],
  uiFilesTruncated: false,
  filename: null as string | null,
}));

vi.mock('../code/store', () => ({
  removeRoot: mocks.removeRoot,
  renameRoot: mocks.renameRoot,
  selectRootFile: mocks.selectRootFile,
  toggleTopLevel: mocks.toggleTopLevel,
  useCodeState: () => ({
    roots: mocks.roots,
    uiFiles: mocks.uiFiles,
    uiFilesTruncated: mocks.uiFilesTruncated,
    filename: mocks.filename,
    parsed: null,
    error: null,
  }),
}));

vi.mock('react-dnd', () => ({ useDrag: () => [{ isDragging: false }, () => {}] }));
vi.mock('../../../redux/hooks', () => ({
  useAppDispatch: () => vi.fn(),
  useAppSelector: () => null,
}));

const root = (name: string, topLevel = true) => ({
  name,
  filename: `src/ui/${name}.tsx`,
  topLevel,
});

// Rows are queried through the name span rather than getByRole: under happy-dom
// the accessibility-tree filter reports this subtree inaccessible (same reason
// CallbackField.spec reaches for querySelector).
const rowNames = () =>
  [...document.querySelectorAll('.ui-designer-code-root-name')].map(n => n.textContent);

const rowFor = (name: string) =>
  [...document.querySelectorAll<HTMLElement>('.ui-designer-code-root-row')].find(
    r => r.querySelector('.ui-designer-code-root-name')?.textContent === name,
  )!;

beforeEach(() => {
  mocks.removeRoot.mockClear();
  mocks.toggleTopLevel.mockClear();
  mocks.selectRootFile.mockClear();
  mocks.uiFiles = [];
  mocks.uiFilesTruncated = false;
  mocks.roots = [root('MainUI'), root('Hud'), root('Card', false)];
  mocks.filename = 'src/ui/MainUI.tsx';
});

describe('when the rail passes no search term', () => {
  it('should list every root', () => {
    render(<CodeRootsList />);

    expect(rowNames()).toEqual(['MainUI', 'Hud', 'Card']);
  });
});

describe('when the rail passes a search term', () => {
  it('should keep only the roots whose name matches, case-insensitively', () => {
    render(<CodeRootsList filter="hu" />);

    expect(rowNames()).toEqual(['Hud']);
  });

  it('should match on any part of the name', () => {
    render(<CodeRootsList filter="ui" />);

    expect(rowNames()).toEqual(['MainUI']);
  });

  it('should list nothing when no root matches', () => {
    render(<CodeRootsList filter="zzz" />);

    expect(rowNames()).toEqual([]);
  });

  it('should ignore surrounding whitespace', () => {
    render(<CodeRootsList filter="  hud  " />);

    expect(rowNames()).toEqual(['Hud']);
  });
});

describe('when a root is a nested-only component', () => {
  it('should gray its row, since it renders nowhere on its own', () => {
    render(<CodeRootsList />);

    expect(rowFor('Card').className).toContain('is-hidden');
    expect(rowFor('MainUI').className).not.toContain('is-hidden');
  });
});

describe('when using a row action', () => {
  it('should delete the root from the trash button', () => {
    render(<CodeRootsList />);
    fireEvent.click(screen.getByLabelText('Delete Hud'));

    expect(mocks.removeRoot).toHaveBeenCalledWith('src/ui/Hud.tsx');
  });

  it('should toggle top-level from the eye button', () => {
    render(<CodeRootsList />);
    fireEvent.click(screen.getByLabelText('Toggle top-level for Card'));

    expect(mocks.toggleTopLevel).toHaveBeenCalledWith('src/ui/Card.tsx');
  });

  it('should not select the root when a row action is used', () => {
    render(<CodeRootsList />);
    fireEvent.click(screen.getByLabelText('Delete Hud'));

    expect(mocks.selectRootFile).not.toHaveBeenCalled();
  });
});

describe('when the scene has react-ecs files outside the managed roots', () => {
  const REASON = 'No component in it returns UI elements directly.';

  beforeEach(() => {
    mocks.uiFiles = [
      { filename: 'src/client/ui/Hud.tsx', label: 'client/ui/Hud.tsx', editable: true },
      { filename: 'src/ui.tsx', label: 'ui.tsx', editable: false, reason: REASON },
    ];
  });

  it('should list them after the roots, by their path below src', () => {
    render(<CodeRootsList />);

    expect(rowNames()).toEqual(['MainUI', 'Hud', 'Card', 'client/ui/Hud.tsx', 'ui.tsx']);
  });

  it('should open one the editor can edit', () => {
    render(<CodeRootsList />);
    fireEvent.click(rowFor('client/ui/Hud.tsx'));

    expect(mocks.selectRootFile).toHaveBeenCalledWith('src/client/ui/Hud.tsx');
  });

  it('should offer no rename, delete or top-level action on them', () => {
    render(<CodeRootsList />);

    expect(rowFor('client/ui/Hud.tsx').querySelector('button')).toBeNull();
  });

  it('should gray out one the editor cannot open, and say why', () => {
    render(<CodeRootsList />);
    const row = rowFor('ui.tsx');

    expect(row.className).toContain('is-unsupported');
    expect(row.getAttribute('aria-disabled')).toBe('true');
    expect(row.getAttribute('title')).toBe(`src/ui.tsx: ${REASON}`);
  });

  it('should put the reason in the row text a screen reader announces', () => {
    render(<CodeRootsList />);

    expect(rowFor('ui.tsx').textContent).toBe(`ui.tsx${REASON}`);
    expect(rowFor('ui.tsx').querySelector('[role="img"]')).toBeNull();
  });

  it('should say when the scene has more files than it checked', () => {
    mocks.uiFilesTruncated = true;
    render(<CodeRootsList />);

    expect(screen.getByText(/some UI files may be\s+missing from this list/)).toBeTruthy();
  });

  it('should say nothing about missing files when it checked them all', () => {
    render(<CodeRootsList />);

    expect(screen.queryByText(/missing from this list/)).toBeNull();
  });

  it('should not open one the editor cannot open', () => {
    render(<CodeRootsList />);
    fireEvent.click(rowFor('ui.tsx'));

    expect(mocks.selectRootFile).not.toHaveBeenCalled();
  });

  it('should filter them by path', () => {
    render(<CodeRootsList filter="client" />);

    expect(rowNames()).toEqual(['client/ui/Hud.tsx']);
  });
});
