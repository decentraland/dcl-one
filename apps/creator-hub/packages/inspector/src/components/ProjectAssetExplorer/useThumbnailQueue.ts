import { useCallback, useMemo, useState } from 'react';

import {
  clearThumbnailRequest,
  selectModelVersions,
  selectThumbnailRequests,
} from '../../redux/app';
import { useAppDispatch, useAppSelector } from '../../redux/hooks';

const MAX_QUEUED_THUMBNAILS = 60;

/**
 * The models among `sources` to draw a thumbnail of: the ones with none saved, each drawn once, and
 * the ones an import asked for. A model imported again under the same path is a new file (a new
 * version in `versions`), so it counts even when the earlier file was given up on, has left a
 * thumbnail behind or is still being drawn.
 *
 * `saved` holds the thumbnails by source; nothing is queued until it is known.
 */
export function useThumbnailQueue(
  sources: readonly string[],
  saved: ReadonlyMap<string, unknown> | undefined,
) {
  const dispatch = useAppDispatch();
  const requests = useAppSelector(selectThumbnailRequests);
  const versions = useAppSelector(selectModelVersions);
  // The last version of each model that was processed.
  const [processed, setProcessed] = useState<ReadonlyMap<string, number>>(new Map());

  const queue = useMemo(
    () =>
      saved
        ? sources
            .filter(
              src =>
                requests.includes(src) ||
                (!saved.has(src) && processed.get(src) !== (versions[src] ?? 0)),
            )
            .slice(0, MAX_QUEUED_THUMBNAILS)
        : [],
    [sources, saved, requests, versions, processed],
  );

  const handleProcessed = useCallback(
    (path: string, _success: boolean, version: number) => {
      setProcessed(current => new Map(current).set(path, version));
      dispatch(clearThumbnailRequest({ path, version }));
    },
    [dispatch],
  );

  return { queue, versions, handleProcessed };
}
