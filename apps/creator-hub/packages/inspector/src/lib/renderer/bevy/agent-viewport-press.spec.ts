import { createViewportPress } from '../../../../agents/bevy/src/viewport-press';
import type { ViewportPress } from '../../../../agents/bevy/src/viewport-press';

describe('createViewportPress', () => {
  let press: ViewportPress<string>;

  beforeEach(() => {
    press = createViewportPress();
    press.start();
  });

  it('should pick only once the button is up', () => {
    press.resolve('chair');
    expect(press.update(false)).toEqual({ released: false, pick: null });
    expect(press.update(true)).toEqual({ released: true, pick: 'chair' });
    expect(press.update(true)).toEqual({ released: false, pick: null });
  });

  it('should pick after the release when what is under it is known later', () => {
    expect(press.update(true)).toEqual({ released: true, pick: null });
    press.resolve('chair');
    expect(press.update(true)).toEqual({ released: false, pick: 'chair' });
  });

  it('should drop what an earlier press landed on', () => {
    press.resolve('chair');
    press.start();
    expect(press.update(true)).toEqual({ released: true, pick: null });
  });

  it('should neither release nor pick once cancelled', () => {
    press.resolve('chair');
    press.cancel();
    expect(press.update(true)).toEqual({ released: false, pick: null });
  });
});
