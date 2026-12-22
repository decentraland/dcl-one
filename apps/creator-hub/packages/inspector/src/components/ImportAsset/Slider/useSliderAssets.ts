import { useEffect, useState } from 'react';
import { isEmote } from '../../AssetPreview/utils';
import type { Asset } from '../types';
import type { AssetWithEmote } from './types';

const hasEmoteName = (asset: Asset) => asset.name.endsWith('_emote');

/**
 * The dialog's assets once each was checked for being an avatar animation, and `isChecking` until
 * then. The checks of a dialog that closed, or whose files changed, are aborted: they run one at
 * a time for the whole page, so they would otherwise hold back the next dialog's.
 */
export function useSliderAssets(_assets: Asset[]) {
  const [assets, setAssets] = useState<AssetWithEmote[]>([]);
  const [isChecking, setIsChecking] = useState(true);

  useEffect(() => {
    const checks = new AbortController();
    setIsChecking(true);

    Promise.all(
      _assets.map(async asset => {
        const isEmoteFile = await isEmote(asset.blob, checks.signal);
        return {
          ...asset,
          isEmote: isEmoteFile,
          name: isEmoteFile && !hasEmoteName(asset) ? `${asset.name}_emote` : asset.name,
        };
      }),
    )
      .catch((error): AssetWithEmote[] => {
        // A file that could not be checked imports as an ordinary model, which is what an
        // unreadable one is taken for anyway; the dialog must not wait on it forever.
        console.error('Error processing assets:', error);
        return _assets;
      })
      .then(checked => {
        if (checks.signal.aborted) return;
        setAssets(checked);
        setIsChecking(false);
      });

    return () => checks.abort();
  }, [_assets]);

  return { assets, setAssets, isChecking };
}
