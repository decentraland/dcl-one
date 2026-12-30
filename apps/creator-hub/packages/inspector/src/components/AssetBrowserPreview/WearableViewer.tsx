import { useMemo, useState } from 'react';
import type { WearableCategory as SchemaWearableCategory } from '@dcl/schemas';

import type { WearableCategory } from '../../lib/logic/wearables';
import { inSentence, t } from '../../lib/i18n';
import { BODY_SHAPE_B, getCategoryLabel } from '../../lib/logic/wearables';
import { BodyShapeToggle } from '../BodyShapeToggle';
import { toWearableWithBlobs } from '../AssetPreview/utils';
import { WearablePreview } from '../WearablePreview';

import styles from './WearableViewer.module.css';

type Props = {
  file: File;
  /** The slot from the file name; a rigged model without one previews as upper body. */
  category?: WearableCategory;
  /** The slot the model's mesh names suggest, for a file whose name gives none. */
  suggestedCategory?: WearableCategory;
};

/** A wearable file on the default avatar, on either body shape. */
export function WearableViewer({ file, category, suggestedCategory }: Props) {
  const [bodyShape, setBodyShape] = useState<string>(BODY_SHAPE_B);
  const slot = category ?? suggestedCategory ?? 'upper_body';
  const blob = useMemo(
    () => toWearableWithBlobs(file, [], slot as SchemaWearableCategory),
    [file, slot],
  );

  return (
    <div className={`ModelViewer ${styles.root}`}>
      <WearablePreview
        id={`wearable-${file.name}`}
        blob={blob}
        profile="default"
        bodyShape={bodyShape as React.ComponentProps<typeof WearablePreview>['bodyShape']}
        disableBackground
        wheelZoom={2}
      />
      <BodyShapeToggle
        className={styles.bodies}
        value={bodyShape}
        onChange={setBodyShape}
      />
      <span className={styles.badge}>
        {category
          ? t('Wearable · {category}', { category: getCategoryLabel(category) })
          : suggestedCategory
            ? t('Wearable · looks like {suggestedCategory}, no slot in its name', {
                suggestedCategory: inSentence(getCategoryLabel(suggestedCategory)),
              })
            : t('Wearable · no slot in its name')}
      </span>
    </div>
  );
}
