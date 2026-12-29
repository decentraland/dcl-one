import * as debugLogStore from './debug-log-store';

const texts = () => debugLogStore.getSnapshot().map(entry => entry.text);

describe('debug-log-store', () => {
  beforeEach(() => debugLogStore.clear());

  describe('when one source logs past the cap', () => {
    it('should drop its oldest lines and keep those of the other source', () => {
      debugLogStore.push(['compile error'], 'preview');
      const lines = Array.from({ length: debugLogStore.MAX_ENTRIES + 2 }, (_, i) => `tick ${i}`);
      debugLogStore.push(lines, 'scene');

      expect(texts()).toEqual(['compile error', ...lines.slice(2)]);
    });
  });

  describe('when one source is cleared', () => {
    it('should keep the lines of the other source', () => {
      debugLogStore.push(['compile error'], 'preview');
      debugLogStore.push(['tick'], 'scene');
      debugLogStore.clear('preview');

      expect(texts()).toEqual(['tick']);
    });
  });
});
