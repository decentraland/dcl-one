import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { Project } from '/shared/types/projects';

import { tracked } from '../../../../tests/utils/analytics';
import { SdkSkills } from '.';

const project = { id: 'project-id', path: '/scenes/old' } as Project;
const updateSdkSkills = vi.fn();

vi.mock('/@/modules/store/translation/utils', () => ({ t: (id: string) => id }));
vi.mock('/@/hooks/useWorkspace', () => ({ useWorkspace: () => ({ updateSdkSkills }) }));

describe('SdkSkills', () => {
  const onClose = vi.fn();

  describe.each([
    { state: 'outdated', installed: true, notice: 'skills' },
    { state: 'missing', installed: false, notice: 'missing_skills' },
  ])('when the skills of the scene are $state', ({ state, installed, notice }) => {
    beforeEach(() => {
      render(
        <SdkSkills
          project={project}
          installed={installed}
          onClose={onClose}
        />,
      );
    });

    it('should update them, track the click and close when the action is clicked', () => {
      fireEvent.click(screen.getByRole('button', { name: `snackbar.sdk_skills.${state}.action` }));

      expect(updateSdkSkills).toHaveBeenCalledWith(project);
      expect(onClose).toHaveBeenCalled();
      expect(tracked('Scene Update Notice')).toEqual([
        { notice, action: 'update', project_id: 'project-id' },
      ]);
    });

    it('should only track a dismissal and close when it is closed', () => {
      fireEvent.click(screen.getByRole('button', { name: 'modal.close' }));

      expect(updateSdkSkills).not.toHaveBeenCalled();
      expect(onClose).toHaveBeenCalled();
      expect(tracked('Scene Update Notice')).toEqual([
        { notice, action: 'dismiss', project_id: 'project-id' },
      ]);
    });
  });
});
