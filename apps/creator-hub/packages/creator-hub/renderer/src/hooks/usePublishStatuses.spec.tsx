import type { ReactNode } from 'react';
import { Provider } from 'react-redux';
import { renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { Project } from '/shared/types/projects';
import type { PublishStatus } from '/shared/types/publish-status';

import { checkPublishStatuses } from '/@/lib/publishStatus';

import { createTestStore } from '../../tests/utils/testStore';
import { usePublishStatuses } from './usePublishStatuses';

vi.mock('/@/lib/publishStatus', () => ({ checkPublishStatuses: vi.fn() }));

const STATUS: PublishStatus = { kind: 'published', place: 'a.dcl.eth', publishedAt: 1 };

const project = (path: string, deployments = {}) =>
  ({
    path,
    title: path,
    scene: { base: '0,0', parcels: ['0,0'] },
    info: { id: path, skipPublishWarning: false, deployments },
  }) as unknown as Project;

describe('usePublishStatuses', () => {
  let store: ReturnType<typeof createTestStore>;
  let report: ((path: string, status: PublishStatus | null) => void)[];

  beforeEach(() => {
    store = createTestStore();
    report = [];
    vi.mocked(checkPublishStatuses).mockImplementation((_, onStatus) => {
      report.push(onStatus);
      return new Promise(() => {});
    });
  });

  const render = (projects: Project[]) =>
    renderHook(({ list }: { list: Project[] }) => usePublishStatuses(list), {
      initialProps: { list: projects },
      wrapper: ({ children }: { children: ReactNode }) => (
        <Provider store={store as never}>{children}</Provider>
      ),
    });

  it('should store each status as it arrives, while the others are still being checked', async () => {
    render([project('/a'), project('/b')]);
    await waitFor(() => expect(report).toHaveLength(1));

    report[0]('/a', STATUS);

    expect(store.getState().publishStatus.byPath).toEqual({ '/a': STATUS });
  });

  it('should not check again when the list is only sorted or rendered again', async () => {
    const { rerender } = render([project('/a'), project('/b')]);
    await waitFor(() => expect(report).toHaveLength(1));

    rerender({ list: [project('/b'), project('/a')] });

    expect(checkPublishStatuses).toHaveBeenCalledTimes(1);
  });

  it('should check again after a publish, and abort the older check', async () => {
    const { rerender } = render([project('/a')]);
    await waitFor(() => expect(report).toHaveLength(1));

    rerender({ list: [project('/a', { 'land:0,0': { publishedAt: 2 } })] });
    await waitFor(() => expect(report).toHaveLength(2));
    const signals = vi.mocked(checkPublishStatuses).mock.calls.map(([, , signal]) => signal);

    expect(signals.map(({ aborted }) => aborted)).toEqual([true, false]);
  });
});
