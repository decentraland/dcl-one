import { useCallback, useMemo, useState } from 'react';

import { clearThumbnailRequest, selectThumbnailRequests } from '../../redux/app';
import { useAppDispatch, useAppSelector } from '../../redux/hooks';

const MAX_QUEUED_THUMBNAILS = 60;

/**
 * The models among `sources` to draw a thumbnail of: the ones with none saved, each drawn once, and
 * the ones an import asked for. A model imported again under the same path is a new file, so its
 * request counts even when the earlier file was given up on or has left a thumbnail behind.
 *
 * `saved` holds the thumbnails by source; nothing is queued until it is known.
 */
export function useThumbnailQueue(
  sources: readonly string[],
  saved: ReadonlyMap<string, unknown> | undefined,
) {
  const dispatch = useAppDispatch();
  const requests = useAppSelector(selectThumbnailRequests);
  const [processed, setProcessed] = useState<ReadonlySet<string>>(new Set());

  const queue = useMemo(
    () =>
      saved
        ? sources
            .filter(src => requests.includes(src) || (!saved.has(src) && !processed.has(src)))
            .slice(0, MAX_QUEUED_THUMBNAILS)
        : [],
    [sources, saved, requests, processed],
  );

  const handleProcessed = useCallback(
    (path: string) => {
      setProcessed(current => new Set(current).add(path));
      dispatch(clearThumbnailRequest(path));
    },
    [dispatch],
  );

  return { queue, handleProcessed };
}
