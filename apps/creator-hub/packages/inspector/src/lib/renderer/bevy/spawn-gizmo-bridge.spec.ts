import { createSpawnGizmoBridge } from './spawn-gizmo-bridge';

describe('createSpawnGizmoBridge', () => {
  let channel: any;
  let onPick: ReturnType<typeof vi.fn>;
  let dragged: boolean;

  beforeEach(() => {
    channel = { onmessage: null, postMessage: vi.fn(), close: vi.fn() };
    onPick = vi.fn();
    dragged = false;
    createSpawnGizmoBridge({ onCommit: vi.fn(), onPick, isDrag: () => dragged, channel });
  });

  const click = () =>
    channel.onmessage({
      data: { to: 'page', msg: { kind: 'spawn-pick', index: 1, target: 'cameraTarget' } },
    });

  it('should report a click on a spawn marker', () => {
    click();
    expect(onPick).toHaveBeenCalledWith(1, 'cameraTarget');
  });

  it('should not pick the marker that a drag started on', () => {
    dragged = true;
    click();
    expect(onPick).not.toHaveBeenCalled();
  });
});
