import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import en from '/@/modules/store/translation/locales/en.json';
import { tracked } from '../../../../tests/utils/analytics';
import { BevyUnsupportedSdk } from '.';

function lookup(locale: object, id: string): unknown {
  return id.split('.').reduce<any>((node, key) => node?.[key], locale);
}

vi.mock('/@/modules/store/translation/utils', () => ({
  t: (id: string) => lookup(en, id) ?? id,
}));

const state = vi.hoisted(() => ({
  projectPath: '/scenes/old',
  isInstallingProject: false,
}));
const updateSdk = vi.fn();

vi.mock('/@/hooks/useEditor', () => ({
  useEditor: () => ({
    project: { id: 'project-id', path: state.projectPath },
    isInstallingProject: state.isInstallingProject,
  }),
}));
vi.mock('/@/hooks/useWorkspace', () => ({ useWorkspace: () => ({ updateSdk }) }));

describe('BevyUnsupportedSdk', () => {
  let onClose: ReturnType<typeof vi.fn<() => void>>;

  const renderNotice = () =>
    render(
      <BevyUnsupportedSdk
        path="/scenes/old"
        onClose={onClose}
      />,
    );
  const updateButton = () =>
    screen.getByRole('button', { name: 'Update dependencies' }) as HTMLButtonElement;

  beforeEach(() => {
    state.projectPath = '/scenes/old';
    state.isInstallingProject = false;
    updateSdk.mockClear();
    onClose = vi.fn<() => void>();
  });

  afterEach(() => {
    cleanup();
  });

  it('should say why the scene opened in Babylon', () => {
    renderNotice();
    expect(screen.getByText(en.editor.bevy_unsupported_sdk)).toBeTruthy();
  });

  describe('when Update dependencies is clicked', () => {
    beforeEach(() => {
      renderNotice();
      fireEvent.click(updateButton());
    });

    it('should update the SDK of the open scene', () => {
      expect(updateSdk).toHaveBeenCalledWith({ id: 'project-id', path: '/scenes/old' });
    });

    it('should track the click', () => {
      expect(tracked('Scene Update Notice')).toEqual([
        { notice: 'unsupported_sdk', action: 'update', project_id: 'project-id' },
      ]);
    });

    it('should stay open until the editor removes it', () => {
      expect(onClose).not.toHaveBeenCalled();
    });
  });

  describe('when an install is running', () => {
    beforeEach(() => {
      state.isInstallingProject = true;
      renderNotice();
    });

    it('should disable the update button', () => {
      expect(updateButton().disabled).toBe(true);
    });
  });

  describe('when another scene is open', () => {
    beforeEach(() => {
      state.projectPath = '/scenes/other';
      renderNotice();
    });

    it('should disable the update button', () => {
      expect(updateButton().disabled).toBe(true);
    });
  });

  describe('when the close button is clicked', () => {
    beforeEach(() => {
      renderNotice();
      fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    });

    it('should close the notice', () => {
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('should track the dismissal', () => {
      expect(tracked('Scene Update Notice')).toEqual([
        { notice: 'unsupported_sdk', action: 'dismiss', project_id: 'project-id' },
      ]);
    });
  });
});
