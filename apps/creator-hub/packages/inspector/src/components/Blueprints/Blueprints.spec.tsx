import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Entity } from '@dcl/ecs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createEngineContext } from '../../lib/data-layer/host/utils/engine';
import type { BlueprintInstanceComponent } from '../../lib/sdk/components';
import type { Blueprint, BlueprintSession, CopyStatus } from '../../lib/sdk/blueprints';
import { EMPTY_STATE } from '../../lib/sdk/blueprints';
import { createOperations } from '../../lib/sdk/operations';
import { ROOT } from '../../lib/sdk/tree';
import { BlueprintsTab, CopyDetails } from '.';
import type { BlueprintsContextValue } from './context';
import { BlueprintsContext } from './context';
import { CreateBlueprintModal } from './CreateBlueprintModal';
import { canKeepBlueprints } from './sdk';

const mocks = vi.hoisted(() => ({
  sdk: null as unknown,
  sceneClient: { getSdkVersion: vi.fn(), updateSdk: vi.fn() },
}));

vi.mock('../../hooks/sdk/useSdk', () => ({ useSdk: () => mocks.sdk }));
vi.mock('../../lib/rpc/scene', () => ({ getSceneClient: () => mocks.sceneClient }));
vi.mock('react-dnd', () => ({ useDrag: () => [{}, () => {}] }));

function setUp(link: Partial<BlueprintInstanceComponent> = {}) {
  const { engine, components } = createEngineContext();
  const operations = createOperations(engine);
  const top = operations.addChild(ROOT, 'Door');
  const part = operations.addChild(top, 'Handle');
  const Link = engine.getComponent(
    'inspector::BlueprintInstance',
  ) as typeof components.BlueprintInstance;
  Link.create(top, {
    blueprint: 'door',
    revision: '1',
    parts: [
      { part: 512, entity: top },
      { part: 513, entity: part },
    ],
    overrides: [],
    ...link,
  });
  mocks.sdk = {
    engine,
    operations,
    components: { Name: engine.getComponent('core-schema::Name') },
    events: { on: vi.fn(), off: vi.fn() },
  };
  return { top, part };
}

const makeSession = (status: CopyStatus = 'ok') => ({
  getStatus: () => status,
  create: vi.fn(async () => 1 as Entity),
  update: vi.fn(async () => {}),
  reset: vi.fn(async () => {}),
  applyToBlueprint: vi.fn(async () => {}),
  unlink: vi.fn(async () => {}),
});

const blueprint = (id: string, name: string): [string, Blueprint] => [
  id,
  { id, name } as Blueprint,
];

function show(
  ui: React.ReactNode,
  value: Partial<BlueprintsContextValue> & { status?: CopyStatus },
) {
  const session = makeSession(value.status);
  render(
    <BlueprintsContext.Provider
      value={{
        session: session as unknown as BlueprintSession,
        state: { ...EMPTY_STATE, isLoaded: true, blueprints: new Map([blueprint('door', 'Door')]) },
        isSdkTooOld: false,
        startCreating: () => {},
        run: async edit => void (await edit()),
        ...value,
      }}
    >
      {ui}
    </BlueprintsContext.Provider>,
  );
  return session;
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('the details of a copy', () => {
  const overrides = [
    { part: 512, component: 'core::Transform', path: ['scale'] },
    { part: 513, component: 'core-schema::Name', path: [] },
  ];

  it('should list the changes of all its parts on the copy itself', () => {
    const { top } = setUp({ overrides });
    show(<CopyDetails entity={top} />, {});

    expect(screen.getByText('Copy of:')).toBeTruthy();
    expect(screen.getAllByRole('listitem').map(item => item.firstChild?.textContent)).toEqual([
      'Transform › Scale',
      'Handle: Name',
    ]);
  });

  it('should list only its own changes on a part', () => {
    const { part } = setUp({ overrides });
    show(<CopyDetails entity={part} />, {});

    expect(screen.getByText('Part of:')).toBeTruthy();
    expect(screen.getAllByRole('listitem')).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'Unlink' })).toBeNull();
  });

  it('should reset and apply one change', () => {
    const { top } = setUp({ overrides });
    const session = show(<CopyDetails entity={top} />, {});

    fireEvent.click(screen.getByRole('button', { name: 'Reset Transform › Scale' }));
    fireEvent.click(screen.getByRole('button', { name: 'Apply Handle: Name to the blueprint' }));

    expect(session.reset).toHaveBeenCalledWith(top, expect.objectContaining(overrides[0]));
    expect(session.applyToBlueprint).toHaveBeenCalledWith(
      top,
      expect.objectContaining(overrides[1]),
    );
  });

  it('should only offer to repair a copy that lost or gained parts', () => {
    const { top } = setUp({ overrides });
    const session = show(<CopyDetails entity={top} />, { status: 'changed' });

    expect(screen.queryByRole('listitem')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Repair' }));

    expect(session.update).toHaveBeenCalledWith(top);
  });

  it('should still let go of a blueprint that is gone', () => {
    const { top } = setUp({ blueprint: 'other' });
    show(<CopyDetails entity={top} />, { status: 'missing' });

    expect(screen.getByRole('alert').textContent).toContain('is not in the scene');
    expect(screen.getByRole('button', { name: 'Unlink' })).toBeTruthy();
  });
});

describe('the blueprints tab', () => {
  beforeEach(() => void setUp());

  it('should list the blueprints that match the search by name', () => {
    const blueprints = new Map([blueprint('b', 'Tree'), blueprint('a', 'Door')]);
    show(<BlueprintsTab />, { state: { ...EMPTY_STATE, isLoaded: true, blueprints } });
    const names = () => screen.getAllByRole('listitem').map(item => item.textContent);
    expect(names()).toEqual(['Door', 'Tree']);

    fireEvent.change(screen.getByPlaceholderText('Search blueprints'), {
      target: { value: 'tr' },
    });

    expect(names()).toEqual(['Tree']);
  });

  it('should name the files it can’t use and the blueprints that contain themselves', () => {
    const problems = [{ path: 'assets/blueprints/x/blueprint.json', message: 'Not valid JSON' }];
    const blueprints = new Map([blueprint('a', 'Door')]);
    const loops = new Set(['a']);
    show(<BlueprintsTab />, { state: { isLoaded: true, blueprints, problems, loops } });

    expect(screen.getAllByRole('alert').map(alert => alert.textContent)).toEqual([
      'assets/blueprints/x/blueprint.json can’t be used: Not valid JSON.',
      '“Door” contains itself, so its copies don’t follow it.',
    ]);
  });

  describe('when the SDK of the scene can’t keep blueprints', () => {
    const { getSdkVersion, updateSdk } = mocks.sceneClient;

    it.each([
      ['7.37.0', 'open it again to use blueprints'],
      ['7.36.0', 'doesn’t support blueprints yet'],
    ])('should offer to update it, and say what to do with %s', async (version, message) => {
      getSdkVersion.mockResolvedValueOnce({ version: '7.36.0' }).mockResolvedValue({ version });
      updateSdk.mockResolvedValue({ ok: true });
      show(<BlueprintsTab />, { session: null, isSdkTooOld: true });

      fireEvent.click(screen.getByRole('button', { name: 'Update SDK' }));

      expect(await screen.findByText(message, { exact: false })).toBeTruthy();
    });
  });
});

describe('whether the scene can keep blueprints', () => {
  it.each([
    ['knows the link', async () => ({ names: ['inspector::BlueprintInstance'] }), true],
    ['does not know it', async () => ({ names: ['inspector::Nodes'] }), false],
    [
      'can’t say what it knows',
      async () => {
        throw new Error('Method GetComponentNames not implemented in server port');
      },
      false,
    ],
  ])('should go by its host, which %s', async (_case, getComponentNames, expected) => {
    await expect(canKeepBlueprints({ getComponentNames })).resolves.toBe(expected);
  });
});

describe('the dialog that names a blueprint', () => {
  it('should start from the name of the entity and create it', async () => {
    const { top } = setUp();
    const onClose = vi.fn();
    const session = show(
      <CreateBlueprintModal
        entities={[top]}
        onClose={onClose}
      />,
      {},
    );
    expect(screen.getByLabelText<HTMLInputElement>('Name').value).toBe('Door');

    fireEvent.click(screen.getByRole('button', { name: 'Create' }));

    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(session.create).toHaveBeenCalledWith([top], 'Door');
  });

  it('should stay open and say why when it can’t be created', async () => {
    const { part } = setUp();
    const onClose = vi.fn();
    const session = show(
      <CreateBlueprintModal
        entities={[part]}
        onClose={onClose}
      />,
      {},
    );
    vi.spyOn(console, 'error').mockImplementation(() => {});
    session.create.mockRejectedValue(new Error('A part can’t become a blueprint'));

    fireEvent.click(screen.getByRole('button', { name: 'Create' }));

    expect((await screen.findByRole('alert')).textContent).toBe('A part can’t become a blueprint');
    expect(onClose).not.toHaveBeenCalled();
  });
});
