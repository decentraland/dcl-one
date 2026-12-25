import { createRequire } from 'node:module';
import { resolve } from 'node:path';

const TOOL = resolve(__dirname, '../../../../agents/bevy/src/tool.ts');

/** The agent's `tool.ts` itself, on a stand-in for the SDK's engine. */
describe('the agent camera lock', () => {
  let locked: boolean;
  let systems: (() => void)[];
  let tool: { setupToolSurface(): void; setCameraLockAllowed(allowed: boolean): void };
  const frame = () => systems.forEach(system => system());

  beforeEach(async () => {
    locked = true;
    systems = [];
    vi.resetModules();
    vi.doMock('../../../../agents/bevy/src/bus', () => ({ bus: { postToPage: vi.fn() } }));
    vi.doMock('../../../../agents/bevy/src/gizmo', () => ({
      getSceneOffset: vi.fn(),
      pointerRay: () => null,
    }));
    // The agent has its own copy of the SDK, so mock the one that `tool.ts` resolves.
    vi.doMock(createRequire(TOOL).resolve('@dcl/sdk/ecs'), () => ({
      engine: { CameraEntity: 2, addSystem: (system: () => void) => systems.push(system) },
      PointerLock: {
        getOrNull: () => ({ isPointerLocked: locked }),
        createOrReplace: (_entity: number, value: { isPointerLocked: boolean }) => {
          locked = value.isPointerLocked;
        },
      },
      Transform: {},
      MeshRenderer: {},
      Material: {},
    }));
    tool = await import(TOOL);
    tool.setupToolSurface();
  });

  afterEach(() => {
    vi.doUnmock('../../../../agents/bevy/src/bus');
    vi.doUnmock('../../../../agents/bevy/src/gizmo');
    vi.resetModules();
  });

  it('should leave the lock alone while the host allows one', () => {
    frame();
    expect(locked).toBe(true);
  });

  it('should turn off a lock the host does not allow, whenever it comes', () => {
    tool.setCameraLockAllowed(false);
    frame();
    expect(locked).toBe(false);
    locked = true;
    frame();
    expect(locked).toBe(false);
  });

  it('should leave the lock alone again once the host allows it', () => {
    tool.setCameraLockAllowed(false);
    frame();
    tool.setCameraLockAllowed(true);
    locked = true;
    frame();
    expect(locked).toBe(true);
  });
});
