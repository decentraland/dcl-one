import { cleanup, render, screen } from '@testing-library/react';
import { engine as sdkEngine } from '@dcl/ecs';
import type { Entity } from '@dcl/ecs';
import { afterEach, describe, expect, it, vi } from 'vitest';

import GltfInspector from './GltfInspector';

const mocks = vi.hoisted(() => ({
  document: null as object | null,
  tool: {},
}));

vi.mock('../../Levels', () => ({ useLevelTabs: () => ({ document: mocks.document }) }));
vi.mock('../../../hooks/sdk/useSdk', () => ({
  useSdk: () => ({
    engine: sdkEngine,
    components: { GltfContainer: { has: () => true, get: () => ({ src: 'wall.glb' }) } },
  }),
}));
vi.mock('../../../hooks/sdk/useHasComponent', () => ({ useHasComponent: () => true }));
vi.mock('../../../hooks/sdk/useComponentInput', () => ({
  useComponentInput: () => ({ getInputProps: () => ({ value: '' }), isValid: true }),
}));
vi.mock('../../../hooks/useAssetOptions', () => ({ useAssetOptions: () => [] }));
vi.mock('../../../redux/hooks', () => ({ useAppSelector: () => undefined }));
vi.mock('./useVisibleTriangles', () => ({ useVisibleTriangles: () => null }));
vi.mock('../../ui', () => ({
  FileUploadField: () => null,
  Dropdown: () => null,
  Label: () => null,
  InfoTooltip: () => null,
}));
vi.mock('../../../lib/tools/registry', () => ({
  getEnabledEditorTools: () => [mocks.tool],
  registerEditorTool: () => {},
}));

describe('the tool that edits a model', () => {
  afterEach(cleanup);

  it('should be offered in the scene, and in an open level if the tool works there', () => {
    const editModel = { label: 'Edit shape', applies: () => true };
    mocks.tool = { editModel };
    render(<GltfInspector entity={512 as Entity} />);
    expect(screen.getByRole('button', { name: 'Edit shape' })).toBeTruthy();
    cleanup();
    mocks.document = {};
    render(<GltfInspector entity={512 as Entity} />);
    expect(screen.queryByRole('button', { name: 'Edit shape' })).toBeNull();
    cleanup();
    mocks.tool = { editModel, worksInLevels: true };
    render(<GltfInspector entity={512 as Entity} />);
    expect(screen.getByRole('button', { name: 'Edit shape' })).toBeTruthy();
  });
});
