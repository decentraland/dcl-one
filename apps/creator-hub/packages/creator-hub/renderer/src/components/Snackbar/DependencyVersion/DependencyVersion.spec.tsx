import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { tracked } from '../../../../tests/utils/analytics';
import { NewDependencyVersion } from '.';

const project = { id: 'project-id', path: '/scenes/old' };
const updatePackages = vi.fn();

vi.mock('/@/modules/store/translation/utils', () => ({ t: (id: string) => id }));
vi.mock('/@/hooks/useEditor', () => ({
  useEditor: () => ({ project, isInstallingProject: false }),
}));
vi.mock('/@/hooks/useWorkspace', () => ({ useWorkspace: () => ({ updatePackages }) }));

describe('NewDependencyVersion', () => {
  const onClose = vi.fn();

  beforeEach(() => {
    updatePackages.mockClear();
    onClose.mockClear();
    render(
      <NewDependencyVersion
        updates={{ '@dcl/sdk': { current: '7.34.0', latest: '7.35.1' } }}
        onClose={onClose}
      />,
    );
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
});
