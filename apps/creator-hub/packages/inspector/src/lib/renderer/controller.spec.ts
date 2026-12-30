import { openAssetFromDataLayer } from './controller';

const getFile = vi.hoisted(() => vi.fn());

vi.mock('../../redux/data-layer', async original => ({
  ...((await original()) as object),
  getDataLayerInterface: () => ({ getFile }),
}));
vi.mock('./babylon/register', () => ({ registerBabylonRenderer: vi.fn() }));
vi.mock('./bevy/register', () => ({ registerBevyRenderer: vi.fn() }));

describe('openAssetFromDataLayer', () => {
  const file = Uint8Array.from({ length: 10 }, (_, i) => i);

  beforeEach(() => {
    getFile.mockReset();
  });

  it('should ask the host for each range', async () => {
    getFile.mockImplementation(async ({ offset, length }) => ({
      content: file.slice(offset, offset + length),
    }));
    const read = openAssetFromDataLayer('a.glb');
    expect(await read(0, 4)).toEqual(file.slice(0, 4));
    expect(await read(8, 4)).toEqual(file.slice(8));
    expect(getFile.mock.calls).toEqual([
      [{ path: 'a.glb', offset: 0, length: 4 }],
      [{ path: 'a.glb', offset: 8, length: 4 }],
    ]);
  });

  it('should transfer the file once when the host answers with all of it', async () => {
    getFile.mockResolvedValue({ content: file });
    const read = openAssetFromDataLayer('a.glb');
    expect(await read(0, 4)).toEqual(file.slice(0, 4));
    expect(await read(6, 2)).toEqual(file.slice(6, 8));
    expect(getFile).toHaveBeenCalledTimes(1);
  });

  it('should reject when the file is missing', async () => {
    getFile.mockRejectedValue(new Error('missing'));
    await expect(openAssetFromDataLayer('a.glb')(0, 4)).rejects.toThrow('missing');
  });
});
