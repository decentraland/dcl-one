import { useCallback, useId } from 'react';
import { IoIosArrowBack, IoIosArrowForward } from 'react-icons/io';
import { FiAlertTriangle, FiInfo } from 'react-icons/fi';
import { t } from '../../../lib/i18n';
import { cx } from '../../../lib/utils/cx';

import { AssetPreview } from '../../AssetPreview';
import { Input } from '../../Input';

import { getAssetSize, getAssetResources } from '../utils';
import { isModelAsset } from '../types';
import type { Asset } from '../types';
import type { AssetWithEmote } from './types';

interface AssetSlidesProps {
  uploadedAssets: AssetWithEmote[];
  currentSlide: number;
  onSlideChange: (newSlide: number) => void;
  onScreenshot: (file: Asset) => (thumbnail?: string) => void;
  /** Whether a model's preview is still waiting for its turn to load. */
  isPreviewQueued: (file: Asset) => boolean;
  onNameChange: (fileIdx: number) => (newName: string) => void;
  isNameUnique: (asset: Asset) => boolean;
}

/**
 * One asset at a time: its preview between the two arrows, its place in the list, and its name
 * and size underneath. Every preview stays mounted, hidden unless it is the current one, so the
 * ones off screen keep loading.
 */
export function AssetSlides({
  uploadedAssets,
  currentSlide,
  onSlideChange,
  onScreenshot,
  isPreviewQueued,
  onNameChange,
  isNameUnique,
}: AssetSlidesProps) {
  const nameId = useId();
  const handlePrevClick = useCallback(() => {
    onSlideChange(Math.max(0, currentSlide - 1));
  }, [currentSlide, onSlideChange]);

  const handleNextClick = useCallback(() => {
    onSlideChange(Math.min(uploadedAssets.length - 1, currentSlide + 1));
  }, [currentSlide, uploadedAssets.length, onSlideChange]);

  const manyAssets = uploadedAssets.length > 1;
  const current = uploadedAssets[currentSlide];
  // The dialog's notice counts the textures of the whole import; this says which models they are.
  const resized = current && isModelAsset(current) ? (current.textureIssues?.length ?? 0) : 0;

  return (
    <div className="content">
      <div className="preview-row">
        {manyAssets && (
          <button
            type="button"
            className="nav-arrow"
            aria-label={t('Previous asset')}
            onClick={handlePrevClick}
            disabled={currentSlide <= 0}
          >
            <IoIosArrowBack />
          </button>
        )}
        <div className="slides">
          {uploadedAssets.map(($, i) => (
            <div
              className={cx('asset', { active: currentSlide === i })}
              key={i}
            >
              <AssetPreview
                value={$.blob}
                resources={getAssetResources($)}
                onScreenshot={onScreenshot($)}
                queued={isPreviewQueued($)}
                isEmote={$.isEmote}
              />
            </div>
          ))}
        </div>
        {manyAssets && (
          <button
            type="button"
            className="nav-arrow"
            aria-label={t('Next asset')}
            onClick={handleNextClick}
            disabled={currentSlide >= uploadedAssets.length - 1}
          >
            <IoIosArrowForward />
          </button>
        )}
      </div>
      {manyAssets && (
        <p className="counter">
          {t('{number} of {total}', { number: currentSlide + 1, total: uploadedAssets.length })}
        </p>
      )}
      {current && (
        <div className="name-field">
          <label htmlFor={nameId}>{t('Asset name')}</label>
          {/* Keyed by slide: the field keeps its own text, and each asset has its own name. */}
          <Input
            key={currentSlide}
            id={nameId}
            value={current.name}
            onChange={onNameChange(currentSlide)}
          />
          {!isNameUnique(current) && (
            <span className="name-error">{t('Filename already exists')}</span>
          )}
          <span className="hint">
            <FiInfo aria-hidden />
            {getAssetSize(current)}
          </span>
          {manyAssets && resized > 0 && (
            <span className="hint texture-hint">
              <FiAlertTriangle aria-hidden />
              {t(
                '{count, plural, one {# texture} other {# textures}} of this model will be resized',
                { count: resized },
              )}
            </span>
          )}
        </div>
      )}
    </div>
  );
}
