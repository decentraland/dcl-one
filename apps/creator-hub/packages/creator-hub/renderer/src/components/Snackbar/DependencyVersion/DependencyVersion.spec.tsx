import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Project } from '/shared/types/projects';

import { tracked } from '../../../../tests/utils/analytics';
import { NewDependencyVersion } from '.';

const project = {
  id: 'project-id',
  path: '/scenes/old',
  dependencyAvailableUpdates: { '@dcl/sdk': { current: '7.34.0', latest: '7.35.1' } },
} as unknown as Project;
const editor: { project: Project | undefined } = { project };
const updatePackages = vi.fn();

vi.mock('/@/modules/store/translation/utils', () => ({ t: (id: string) => id }));
vi.mock('/@/hooks/useEditor', () => ({
  useEditor: () => ({ project: editor.project, isInstallingProject: false }),
}));
vi.mock('/@/hooks/useWorkspace', () => ({ useWorkspace: () => ({ updatePackages }) }));

describe('NewDependencyVersion', () => {
  const onClose = vi.fn();

  const renderNotice = () =>
    render(
      <NewDependencyVersion
        project={project}
        onClose={onClose}
      />,
    );

  beforeEach(() => {
    editor.project = project;
    updatePackages.mockClear();
    onClose.mockClear();
    renderNotice();
  });

  afterEach(cleanup);

  it('should show the installed version and the one the update installs', () => {
    expect(screen.getByText('SDK 7.34.0 → 7.35.1')).toBeTruthy();
  });

  it('should update the open scene and close when Update is clicked', () => {
    fireEvent.click(screen.getByRole('button', { name: /actions\.update/ }));

    expect(updatePackages).toHaveBeenCalledWith(project);
    expect(onClose).toHaveBeenCalled();
    expect(tracked('Scene Update Notice')).toEqual([
      { notice: 'dependencies', action: 'update', project_id: 'project-id' },
    ]);
  });

  it('should track a dismissal and update nothing when it is closed', () => {
    fireEvent.click(screen.getByRole('button', { name: 'modal.close' }));

    expect(updatePackages).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
    expect(tracked('Scene Update Notice')).toEqual([
      { notice: 'dependencies', action: 'dismiss', project_id: 'project-id' },
    ]);
  });

  describe('when the scene is still opening, so the editor has no project', () => {
    beforeEach(() => {
      cleanup();
      editor.project = undefined;
      renderNotice();
    });

    it('should not track an update, as none starts', () => {
      fireEvent.click(screen.getByRole('button', { name: /actions\.update/ }));

      expect(updatePackages).not.toHaveBeenCalled();
      expect(tracked('Scene Update Notice')).toEqual([]);
    });

    it('should track a dismissal with the project of the notice', () => {
      fireEvent.click(screen.getByRole('button', { name: 'modal.close' }));

      expect(tracked('Scene Update Notice')).toEqual([
        { notice: 'dependencies', action: 'dismiss', project_id: 'project-id' },
      ]);
    });
  });
});
