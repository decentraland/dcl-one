import { replaceBackground } from './cut-out';

const SLATE = [53, 66, 79] as const;

/** An image of one letter for each pixel. */
const draw = (rows: string[], colors: Record<string, number[]>) => ({
  width: rows[0].length,
  height: rows.length,
  data: new Uint8ClampedArray([...rows.join('')].flatMap(letter => [...colors[letter], 255])),
});
const read = ({ data }: { data: Uint8ClampedArray }, pixel: number) => [
  ...data.slice(pixel * 4, pixel * 4 + 3),
];

describe('replaceBackground', () => {
  const colors = { '.': [10, 10, 16], o: [200, 40, 40], g: [18, 16, 17], d: [0, 0, 8] };

  it('should change what is around something, but not what is enclosed by it', () => {
    const image = draw(['.....', '.ooo.', '.o.o.', '.ooo.', '.....'], colors);
    replaceBackground(image, SLATE);
    expect(read(image, 0)).toEqual([...SLATE]);
    expect(read(image, 6)).toEqual(colors.o);
    expect(read(image, 12)).toEqual(colors['.']);
  });

  it('should keep the light around something, and what is darker than the background', () => {
    const image = draw(['....', '.gd.', '....'], colors);
    replaceBackground(image, SLATE);
    expect(read(image, 5)).toEqual([61, 72, 80]);
    expect(read(image, 6)).toEqual(colors.d);
  });

  it('should leave an image without a plain background alone', () => {
    const image = draw(['...', '.o.', '..o'], colors);
    replaceBackground(image, SLATE);
    expect(read(image, 0)).toEqual(colors['.']);
  });
});
