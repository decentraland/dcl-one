import { vi } from 'vitest';

import type { EngineWindow } from './console';
import { BEVY_ENGINE_URL, buildEngineUrl, mountBevyEngine } from './engine-iframe';

describe('BEVY_ENGINE_URL', () => {
  it('should point at our engine.html host page (not the package`s CDN index.html)', () => {
    expect(BEVY_ENGINE_URL).toBe('/bevy-engine/engine.html');
  });
});

describe('buildEngineUrl', () => {
  it('should return the bare directory URL when no realm/position given', () => {
    expect(buildEngineUrl('/bevy-engine/')).toBe('/bevy-engine/');
  });

  it('should append realm + position as query params', () => {
    const url = buildEngineUrl('/bevy-engine/', 'http://localhost:8004', '0,0');
    expect(url).toContain('/bevy-engine/?');
    const query = new URLSearchParams(url.split('?')[1]);
    expect(query.get('realm')).toBe('http://localhost:8004');
    expect(query.get('position')).toBe('0,0');
  });

  it('should include only realm when position is omitted', () => {
    const url = buildEngineUrl('/bevy-engine/', 'http://localhost:8004');
    expect(url).toContain('realm=');
    expect(url).not.toContain('position=');
  });

  it('should append systemScene when given', () => {
    const url = buildEngineUrl(
      '/bevy-engine/',
      'http://localhost:8004',
      '0,0',
      'http://localhost:8005',
    );
    const query = new URLSearchParams(url.split('?')[1]);
    expect(query.get('systemScene')).toBe('http://localhost:8005');
  });

  it('should append preview=true when preview is set (#1391 out-of-bounds visibility)', () => {
    const url = buildEngineUrl(
      '/bevy-engine/',
      'http://localhost:8004',
      '0,0',
      'http://localhost:8005',
      true,
    );
    const query = new URLSearchParams(url.split('?')[1]);
    expect(query.get('preview')).toBe('true');
  });

  it('should omit preview when not set', () => {
    const url = buildEngineUrl('/bevy-engine/', 'http://localhost:8004', '0,0');
    expect(url).not.toContain('preview');
  });

  it('should pass only realm/position/systemScene (portables + boot are the host page`s job)', () => {
    // buildEngineUrl targets the engine.html host page, which drives the boot contract itself; the URL carries no boot params.
    const url = buildEngineUrl(
      '/bevy-engine/engine.html',
      'http://localhost:8004',
      '0,0',
      'http://localhost:8005',
    );
    expect(url).not.toContain('portables');
    expect(url).not.toContain('embed');
  });
});

/** Boot handshake tests for the engine iframe, with a fake iframe in place of the wasm (which can't run in happy-dom): poll-until-ready and the boot timeout. */
describe('mountBevyEngine', () => {
  let container: HTMLElement;

  function fakeIframe(contentWindow: EngineWindow | null) {
    const el = document.createElement('div') as unknown as HTMLIFrameElement;
    Object.defineProperty(el, 'contentWindow', { value: contentWindow, writable: true });
    return el;
  }

  beforeEach(() => {
    vi.useFakeTimers();
    container = document.createElement('div');
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('should resolve once the engine console appears, and attach the iframe', async () => {
    const engineWindow = {} as EngineWindow;
    const iframe = fakeIframe(engineWindow);

    const promise = mountBevyEngine({
      container,
      createIframe: () => iframe,
      bootTimeoutMs: 10_000,
    });

    expect(container.contains(iframe)).toBe(true);

    vi.advanceTimersByTime(500);
    engineWindow.engine_console_command_args = async () => '';
    await vi.advanceTimersByTimeAsync(250);

    const mount = await promise;
    expect(mount.engineWindow).toBe(engineWindow);
    expect(mount.iframe).toBe(iframe);
  });

  it('should reject and remove the iframe if the engine never becomes ready', async () => {
    const iframe = fakeIframe({} as EngineWindow);

    const promise = mountBevyEngine({
      container,
      createIframe: () => iframe,
      bootTimeoutMs: 40_000,
    });
    // Swallow the rejection and assert after advancing time, avoiding an unhandled-rejection warning.
    const settled = promise.catch((e: Error) => e);

    await vi.advanceTimersByTimeAsync(40_000);

    const result = await settled;
    expect(result).toBeInstanceOf(Error);
    expect((result as Error).message).toContain('did not become ready');
    expect(container.contains(iframe)).toBe(false);
  });

  it('should point the iframe at the engine directory (trailing slash, not index.html)', () => {
    const iframe = fakeIframe({} as EngineWindow);
    mountBevyEngine({ container, createIframe: () => iframe, bootTimeoutMs: 1000 }).catch(() => {});
    // A directory URL, so the engine's relative service-worker and asset paths resolve under /bevy-engine/.
    expect(iframe.src).toContain('/bevy-engine/');
    expect(iframe.src).not.toContain('index.html');
  });

  it('should pass realm + position through to the iframe URL', () => {
    const iframe = fakeIframe({} as EngineWindow);
    mountBevyEngine({
      container,
      createIframe: () => iframe,
      bootTimeoutMs: 1000,
      realm: 'http://localhost:8004',
      position: '0,0',
    }).catch(() => {});
    expect(iframe.src).toContain('realm=');
    expect(iframe.src).toContain('position=');
  });
});
