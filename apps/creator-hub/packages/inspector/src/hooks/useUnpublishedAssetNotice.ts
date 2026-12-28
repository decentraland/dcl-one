import { useCallback } from 'react';

import { selectIsUnpublished } from '../redux/app';
import { useAppDispatch, useAppSelector } from '../redux/hooks';
import { setUnpublishedAssetNotice } from '../redux/ui';

/**
 * Returns a function to call when a scene file is put in the scene: when `.dclignore` leaves it
 * out of the published scene, it opens the notice that offers to move it to `assets/`.
 */
export function useUnpublishedAssetNotice() {
  const dispatch = useAppDispatch();
  const isUnpublished = useAppSelector(selectIsUnpublished);
  return useCallback(
    (path: string) => {
      if (isUnpublished(path)) dispatch(setUnpublishedAssetNotice({ path }));
    },
    [dispatch, isUnpublished],
  );
}
