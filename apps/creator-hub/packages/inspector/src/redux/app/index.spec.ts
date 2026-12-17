import type { RootState } from '../store';
import {
  appState,
  selectIsUnpublished,
  updateProjectFiles,
  updatePublishRules,
  upsertThumbnail,
  updateThumbnails,
} from './index';

const thumbnail = (path: string, byte: number) => ({ path, content: new Uint8Array([byte]) });

describe('redux/app', () => {
  describe('upsertThumbnail', () => {
    it('should add a new thumbnail and replace an existing one in place', () => {
      const loaded = appState.reducer(
        undefined,
        updateThumbnails({
          files: [thumbnail('thumbnails/a.png', 1), thumbnail('thumbnails/b.png', 2)],
        }),
      );
      const replaced = appState.reducer(loaded, upsertThumbnail(thumbnail('thumbnails/a.png', 9)));
      const added = appState.reducer(replaced, upsertThumbnail(thumbnail('thumbnails/c.png', 3)));
      expect(added.thumbnails.map($ => [$.path, $.content[0]])).toEqual([
        ['thumbnails/a.png', 9],
        ['thumbnails/b.png', 2],
        ['thumbnails/c.png', 3],
      ]);
    });
  });

  describe('updatePublishRules', () => {
    it('should replace the listed .dclignore and keep the listing', () => {
      const listed = appState.reducer(
        undefined,
        updateProjectFiles({ paths: ['assets/a.glb'], dclIgnore: 'node_modules\n' }),
      );
      const saved = appState.reducer(listed, updatePublishRules('node_modules\n/assets/a.glb\n'));
      expect(saved.projectFiles).toEqual({
        paths: ['assets/a.glb'],
        dclIgnore: 'node_modules\n/assets/a.glb\n',
      });
      expect(selectIsUnpublished({ app: saved } as RootState)('assets/a.glb')).toBe(true);
    });

    it('should do nothing before the scene folder is listed', () => {
      const saved = appState.reducer(undefined, updatePublishRules('/assets/a.glb\n'));
      expect(saved.projectFiles).toBeUndefined();
    });
  });
});
