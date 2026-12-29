import { cleanup, render, screen } from '@testing-library/react';
import { engine as sdkEngine } from '@dcl/ecs';
import type { Entity } from '@dcl/ecs';
import { afterEach, describe, expect, it, vi } from 'vitest';

import GltfInspector from './GltfInspector';

const mocks = vi.hoisted(() => ({ document: null as object | null }));

vi.mock('../../Blueprints', () => ({ useBlueprintTabs: () => ({ document: mocks.document }) }));
vi.mock('../../../hooks/sdk/useSdk', () => ({
  useSdk: () => ({
    engine: sdkEngine,
    components: { GltfContainer: { get: () => ({ src: 'wall.glb' }) } },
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
  getEnabledEditorTools: () => [{ editModel: { label: 'Edit shape', applies: () => true } }],
}));

describe('the tool that edits a model', () => {
  afterEach(cleanup);

  it('should be offered in the scene, and not in an open blueprint', () => {
    render(<GltfInspector entity={512 as Entity} />);
    expect(screen.getByRole('button', { name: 'Edit shape' })).toBeTruthy();
    cleanup();
    mocks.document = {};
    render(<GltfInspector entity={512 as Entity} />);
    expect(screen.queryByRole('button', { name: 'Edit shape' })).toBeNull();
  });
});
