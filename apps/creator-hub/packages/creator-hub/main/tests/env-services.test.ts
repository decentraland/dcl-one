import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Env } from '/shared/types/env';

vi.mock('electron', () => ({ app: {}, BrowserWindow: {}, clipboard: {}, dialog: {}, shell: {} }));
vi.mock('electron-log/main', () => ({ default: { info: vi.fn(), warn: vi.fn() } }));

const { fetchAuthIdentity, setEnvOverride } = await import('../src/modules/electron');
const { getPeerUrl, getWorldsContentUrl } = await import('../src/modules/catalyst');

const IDENTITY_ID = '00000000-0000-0000-0000-000000000000';
const VERIFIER = 'a'.repeat(43);

describe('when the app runs against dcl2', () => {
  beforeEach(() => {
    setEnvOverride(Env.DCL2);
  });

  afterEach(() => {
    setEnvOverride(null);
  });

  it('should use its gateway for the catalyst and Worlds', () => {
    expect(getPeerUrl()).toBe('https://dcl2.dev');
    expect(getWorldsContentUrl()).toBe('https://dcl2.dev/worlds-content-server');
  });
});

describe('fetchAuthIdentity', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    fetchMock.mockReset().mockResolvedValue(new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each(['https://dcl.dev/auth-api', 'https://dcl2.dev/auth-api'])(
    'should pick up an identity from %s',
    async base => {
      await expect(fetchAuthIdentity(base, IDENTITY_ID, VERIFIER)).resolves.toEqual({
        status: 200,
        body: '{}',
      });
      expect(String(fetchMock.mock.calls[0][0])).toBe(`${base}/identities/${IDENTITY_ID}`);
    },
  );

  it.each([
    'https://dcl2.dev',
    'http://dcl2.dev/auth-api',
    'https://other.dcl2.dev/auth-api',
    'https://dcl2.dev.example.com/auth-api',
  ])('should refuse %s without a request', async base => {
    await expect(fetchAuthIdentity(base, IDENTITY_ID, VERIFIER)).rejects.toThrow(
      'Invalid identity pickup',
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
