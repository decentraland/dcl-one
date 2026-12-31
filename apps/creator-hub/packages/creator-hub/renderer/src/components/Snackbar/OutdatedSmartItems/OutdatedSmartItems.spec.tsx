import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setActiveSceneClient } from '/@/modules/rpc/active-scene';
import type { SceneRpcClient } from '/@/modules/rpc/scene/client';
import en from '/@/modules/store/translation/locales/en.json';
import es from '/@/modules/store/translation/locales/es.json';
import zh from '/@/modules/store/translation/locales/zh.json';
import { tracked } from '../../../../tests/utils/analytics';
import { OutdatedSmartItems } from '.';

vi.mock('/@/modules/store/translation/utils', () => ({
  t: (id: string, values?: Record<string, unknown>) =>
    values ? `${id} ${JSON.stringify(values)}` : id,
}));

vi.mock('/@/hooks/useEditor', () => ({ useEditor: () => ({ project: { id: 'project-id' } }) }));

describe('OutdatedSmartItems', () => {
  const updateSmartItems = vi.fn<() => Promise<void>>();
  let onClose: ReturnType<typeof vi.fn<() => void>>;

  beforeEach(() => {
    updateSmartItems.mockResolvedValue();
    setActiveSceneClient({ updateSmartItems } as unknown as SceneRpcClient);
    onClose = vi.fn<() => void>();
    render(
      <OutdatedSmartItems
        count={3}
        onClose={onClose}
      />,
    );
  });

  afterEach(() => {
    cleanup();
    setActiveSceneClient(null);
    updateSmartItems.mockReset();
  });

  it('should say how many smart items are outdated', () => {
    expect(screen.getByText(/"count":3/)).toBeTruthy();
  });

  it('should ask the editor for the update and close when Update is clicked', () => {
    fireEvent.click(screen.getByRole('button', { name: /actions\.update/ }));

    expect(updateSmartItems).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalled();
    expect(tracked('Scene Update Notice')).toEqual([
      { notice: 'smart_items', action: 'update', project_id: 'project-id' },
    ]);
  });

  it('should only close when it is dismissed', () => {
    const dismiss = screen
      .getAllByRole('button')
      .find(button => !/actions\.update/.test(button.textContent ?? ''))!;
    fireEvent.click(dismiss);

    expect(updateSmartItems).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
    expect(tracked('Scene Update Notice')).toEqual([
      { notice: 'smart_items', action: 'dismiss', project_id: 'project-id' },
    ]);
  });

  it.each([
    ['en', en],
    ['es', es],
    ['zh', zh],
  ])('should have every label in %s', (_name, { snackbar }) => {
    expect(snackbar.outdated_smart_items).toEqual({
      title: expect.stringContaining('count'),
      actions: { update: expect.any(String) },
    });
    expect(snackbar.generic).toMatchObject({
      updating_smart_items: expect.any(String),
      smart_items_updated: expect.stringContaining('count'),
      smart_items_partly_updated: expect.stringContaining('failed'),
      smart_items_update_failed: expect.any(String),
    });
  });
});
