import { describe, expect, it, vi } from 'vitest';

import { LevelFormatError } from '../../lib/sdk/levels';
import { getErrorText } from './labels';

vi.mock('../../lib/logic/config', async importOriginal => ({
  ...((await importOriginal()) as object),
  getConfig: () => ({ locale: 'es' }),
}));

describe('when an edit of a level fails in Spanish', () => {
  it('should translate what is wrong with the file of a level', () => {
    expect(getErrorText(new LevelFormatError('The file is not a level'))).toBe(
      'El archivo no es un nivel',
    );
  });

  it.each(['Falta assets/{door.glb', 'Falta assets/door ## 2.glb'])(
    'should show %s as it is, whatever the file is called',
    message => {
      expect(getErrorText(new Error(message))).toBe(message);
    },
  );
});
