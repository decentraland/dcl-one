import { describe, expect, it, vi } from 'vitest';

import type { Project } from '/shared/types/projects';

import { npm, pkg } from '#preload';

import { createTestStore } from '../../../../tests/utils/testStore';
import { actions as workspaceActions } from '.';
import { describeSdkUpdate } from './utils';

const PROJECT = { id: 'test-project', path: '/test/scene' } as Project;

const COMMIT_BUILD_SDK_WITH_OUTDATED_RUNTIME = {
  ...PROJECT,
  // The outdated check skips a commit-build SDK, so only the runtime is reported.
  dependencyAvailableUpdates: { '@dcl/js-runtime': { current: '7.0.0', latest: '7.1.0' } },
} as Project;

describe('updatePackages', () => {
  it('installs the latest version of each package with an update', async () => {
    const store = createTestStore();

    await store
      .dispatch(
        workspaceActions.updatePackages({
          ...PROJECT,
          dependencyAvailableUpdates: { '@dcl/sdk': { current: '7.0.0', latest: '7.1.0' } },
        } as Project),
      )
      .unwrap();

    expect(npm.install).toHaveBeenCalledWith('/test/scene', ['@dcl/sdk@7.1.0']);
  });

  it('runs no install when there is nothing to update', async () => {
    const store = createTestStore();

    await store
      .dispatch(workspaceActions.updatePackages({ ...PROJECT, dependencyAvailableUpdates: {} }))
      .unwrap();

    expect(npm.install).not.toHaveBeenCalled();
  });

  describe('when tracking whether the scene is installing', () => {
    const OUTDATED = {
      ...PROJECT,
      dependencyAvailableUpdates: { '@dcl/sdk': { current: '7.0.0', latest: '7.1.0' } },
    } as Project;

    it('should count as installing from the start until the update ends', async () => {
      const store = createTestStore();

      const update = store.dispatch(workspaceActions.updatePackages(OUTDATED));

      expect(npm.install).not.toHaveBeenCalled();
      expect(store.getState().editor.isInstallingProject).toBe(true);
      await update;
      expect(store.getState().editor.isInstallingProject).toBe(false);
    });

    it('should stop counting as installing when the install fails', async () => {
      vi.mocked(npm.install).mockRejectedValueOnce(new Error('offline'));
      const store = createTestStore();

      await store.dispatch(workspaceActions.updatePackages(OUTDATED));

      expect(store.getState().editor.isInstallingProject).toBe(false);
    });

    it('should stop counting as installing when it fails before the install', async () => {
      vi.mocked(pkg.getPackageVersion).mockRejectedValueOnce(new Error('unreadable'));
      const store = createTestStore();

      await store.dispatch(workspaceActions.updatePackages(OUTDATED));

      expect(npm.install).not.toHaveBeenCalled();
      expect(store.getState().editor.isInstallingProject).toBe(false);
    });

    it('should not count as installing when there is nothing to update', async () => {
      const store = createTestStore();

      const update = store.dispatch(
        workspaceActions.updatePackages({ ...PROJECT, dependencyAvailableUpdates: {} }),
      );

      expect(store.getState().editor.isInstallingProject).toBe(false);
      await update;
      expect(store.getState().editor.isInstallingProject).toBe(false);
    });
  });

  describe('when the SDK is a commit build and only the runtime is reported', () => {
    it('should leave the SDK on its build', async () => {
      const store = createTestStore();

      await store
        .dispatch(workspaceActions.updatePackages(COMMIT_BUILD_SDK_WITH_OUTDATED_RUNTIME))
        .unwrap();

      expect(npm.install).toHaveBeenCalledWith('/test/scene', ['@dcl/js-runtime@7.1.0']);
    });
  });
});

describe('describeSdkUpdate', () => {
  it('should name the SDK once when both packages are updated', () => {
    expect(
      describeSdkUpdate({
        '@dcl/sdk': { current: '7.0.0', latest: '7.1.0' },
        '@dcl/js-runtime': { current: '7.0.0', latest: '7.1.0' },
      }),
    ).toBe('SDK 7.0.0 → 7.1.0');
  });

  it('should leave out an installed version that is not known', () => {
    expect(describeSdkUpdate({ '@dcl/sdk': { current: '', latest: '7.1.0' } })).toBe('SDK 7.1.0');
  });

  it('should be empty when the new version is only a dist-tag', () => {
    expect(describeSdkUpdate({ '@dcl/sdk': { current: '', latest: 'latest' } })).toBe('');
  });

  it('should be empty when the SDK stays on its build and only the runtime is updated', () => {
    expect(
      describeSdkUpdate(COMMIT_BUILD_SDK_WITH_OUTDATED_RUNTIME.dependencyAvailableUpdates),
    ).toBe('');
  });
});

describe('updateSdk', () => {
  describe('when the outdated check found an SDK update', () => {
    it('should install the version it found', async () => {
      const store = createTestStore();

      await store
        .dispatch(
          workspaceActions.updateSdk({
            ...PROJECT,
            dependencyAvailableUpdates: { '@dcl/sdk': { current: '7.0.0', latest: '7.1.0' } },
          } as Project),
        )
        .unwrap();

      expect(npm.install).toHaveBeenCalledWith('/test/scene', ['@dcl/sdk@7.1.0']);
    });
  });

  describe('when the outdated check found nothing', () => {
    it('should install the latest SDK', async () => {
      const store = createTestStore();

      await store
        .dispatch(workspaceActions.updateSdk({ ...PROJECT, dependencyAvailableUpdates: {} }))
        .unwrap();

      expect(npm.install).toHaveBeenCalledWith('/test/scene', ['@dcl/sdk@latest']);
    });
  });

  describe('when the SDK is a commit build and only the runtime is reported', () => {
    it('should install the latest SDK beside the runtime update', async () => {
      const store = createTestStore();

      await store
        .dispatch(workspaceActions.updateSdk(COMMIT_BUILD_SDK_WITH_OUTDATED_RUNTIME))
        .unwrap();

      expect(npm.install).toHaveBeenCalledWith('/test/scene', [
        '@dcl/sdk@latest',
        '@dcl/js-runtime@7.1.0',
      ]);
    });
  });
});
