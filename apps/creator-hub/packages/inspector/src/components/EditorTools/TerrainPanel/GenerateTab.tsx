import React, { useEffect, useRef, useState } from 'react';

import { t } from '../../../lib/i18n';
import { Button } from '../../Button';
import { CheckboxField, RangeField } from '../../ui';
import type { GenerateRecipe, GreyImage, HeightPicture } from '../../../lib/tools/terrain/generate';
import { MAX_HEIGHTMAP_SIDE, readHeightmap } from '../../../lib/tools/terrain/heightmap';
import { heightRangeOf } from '../../../lib/tools/terrain/png-write';
import { Segmented, numberOf, useImagePicker } from './controls';
import type { Props } from './controls';

import styles from './TerrainPanel.module.css';
import { Hint, Info } from '../shared/Hint';

/** How long the form rests before the viewport previews it again. */
const PREVIEW_DELAY_MS = 150;

type Form = 'hills' | 'heightmap' | 'base' | null;

/** Preview a recipe in the viewport while its form changes; Apply saves it, Cancel restores. */
function useLivePreview(perform: Props['perform'], recipe: GenerateRecipe | null) {
  const performRef = useRef(perform);
  performRef.current = perform;
  useEffect(() => {
    if (!recipe) return;
    const timer = setTimeout(
      () => void performRef.current({ type: 'previewGenerate', recipe }),
      PREVIEW_DELAY_MS,
    );
    return () => clearTimeout(timer);
  }, [recipe]);
}

const ApplyBar: React.FC<{
  busy: boolean;
  canApply?: boolean;
  onApply(): void;
  onCancel(): void;
}> = ({ busy, canApply = true, onApply, onCancel }) => (
  <div className={styles.buttons}>
    <Button
      variant="primary"
      size="sm"
      disabled={busy || !canApply}
      onClick={onApply}
    >
      {t('Apply')}
    </Button>
    <Hint label={t('Back to the other ways to make ground; the ground stays as it was')}>
      <Button
        variant="secondary"
        size="sm"
        disabled={busy}
        onClick={onCancel}
      >
        {t('Cancel')}
      </Button>
    </Hint>
  </div>
);

const HillsForm: React.FC<Props & { busy: boolean; close(): void }> = ({
  state,
  perform,
  busy,
  close,
}) => {
  const top = Math.max(1, Math.floor(state.maxHeight));
  const [recipe, setRecipe] = useState<GenerateRecipe & { kind: 'hills' }>({
    kind: 'hills',
    height: Math.min(4, top),
    size: 24,
    roughness: 0.45,
    seed: 1 + Math.floor(Math.random() * 9999),
    base: 0,
  });
  useLivePreview(perform, recipe);
  const set = (patch: Partial<typeof recipe>) => setRecipe({ ...recipe, ...patch });
  return (
    <div className={styles.layerEditor}>
      <RangeField
        label={t('Height (m)')}
        min={0.5}
        max={top}
        step={0.5}
        value={recipe.height}
        onChange={e => set({ height: numberOf(e) })}
      />
      <RangeField
        label={t('Hill size (m)')}
        min={4}
        max={96}
        step={2}
        value={recipe.size}
        onChange={e => set({ size: numberOf(e) })}
      />
      <RangeField
        label={t('Roughness')}
        min={0}
        max={0.8}
        step={0.05}
        value={recipe.roughness}
        onChange={e => set({ roughness: numberOf(e) })}
      />
      <RangeField
        label={t('Base (m)')}
        min={0}
        max={Math.max(0, top - recipe.height)}
        step={0.5}
        value={recipe.base}
        onChange={e => set({ base: numberOf(e) })}
      />
      <Button
        variant="text"
        size="sm"
        onClick={() => set({ seed: 1 + Math.floor(Math.random() * 9999) })}
      >
        {t('Randomize')}
      </Button>
      <ApplyBar
        busy={busy}
        onApply={() => {
          close();
          void perform({ type: 'applyGenerate' });
        }}
        onCancel={() => {
          close();
          void perform({ type: 'cancelGenerate' });
        }}
      />
    </div>
  );
};

/** Draws a picture's pixels as they are, one canvas pixel each, scaled by CSS. */
const PictureCanvas: React.FC<{ picture: HeightPicture }> = ({ picture }) => {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const context = canvas.current?.getContext('2d');
    if (!context) return;
    const pixels = new Uint8ClampedArray(picture.pixels);
    context.putImageData(new ImageData(pixels, picture.width, picture.height), 0, 0);
  }, [picture]);
  return (
    <canvas
      ref={canvas}
      width={picture.width}
      height={picture.height}
      role="img"
      aria-label={t('The terrain the heightmap gives, seen from above')}
    />
  );
};

const HeightmapForm: React.FC<Props & { busy: boolean; close(): void }> = ({
  state,
  perform,
  busy,
  close,
}) => {
  const top = Math.max(1, Math.floor(state.maxHeight));
  const picker = useImagePicker(t('Heightmap image'), file => void open(file));
  const [image, setImage] = useState<{ grey: GreyImage; name: string } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [settings, setSettings] = useState({
    low: 0,
    high: Math.min(8, top),
    fit: 'stretch' as 'stretch' | 'crop',
    smooth: 1,
  });
  const [recipe, setRecipe] = useState<GenerateRecipe | null>(null);
  useEffect(() => {
    setRecipe(image ? { kind: 'heightmap', image: image.grey, ...settings } : null);
  }, [image, settings]);
  useLivePreview(perform, recipe);

  const open = async (file: File | undefined) => {
    if (!file) return;
    setProblem(null);
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const grey = await readHeightmap(bytes, file.name);
      setImage({ grey, name: file.name });
      // A heightmap this tool exported carries its heights: it reads back as it was.
      const range = heightRangeOf(grey.text);
      if (range) {
        setSettings(current => ({
          ...current,
          low: range.low,
          high: Math.min(range.high, state.maxHeight),
          fit: 'stretch',
          smooth: 0,
        }));
      }
    } catch (e) {
      setProblem(e instanceof Error ? e.message : String(e));
    }
  };
  const set = (patch: Partial<typeof settings>) => setSettings({ ...settings, ...patch });

  return (
    <div className={styles.layerEditor}>
      <div className={styles.row}>
        <Button
          variant="secondary"
          size="sm"
          onClick={picker.open}
        >
          {image ? t('Choose another…') : t('Choose an image…')}
        </Button>
        {image && <span className={styles.hint}>{image.name}</span>}
        <Info
          text={t(
            "Black is the lowest ground and white the highest; the image's top is the scene's north. A 16-bit greyscale PNG gives the smoothest slopes; JPEG and WebP are read at 8 bits. Up to {MAX_HEIGHTMAP_SIDE} pixels a side. Heights stop at this scene's limit of {maxHeight} m.",
            { MAX_HEIGHTMAP_SIDE, maxHeight: state.maxHeight.toFixed(1) },
          )}
        />
      </div>
      {picker.input}
      {problem && <p className={styles.error}>{problem}</p>}
      {image && state.generatePicture && (
        <figure className={styles.heightmapPreview}>
          <PictureCanvas picture={state.generatePicture} />
          <figcaption className={styles.hint}>
            {t(
              'What applying gives, seen from above with north up. Clear areas are outside the scene.',
            )}
          </figcaption>
        </figure>
      )}
      <div className={styles.row}>
        <RangeField
          label={t('Black (m)')}
          min={0}
          max={top}
          step={0.5}
          value={settings.low}
          onChange={e => set({ low: Math.min(numberOf(e), settings.high) })}
        />
        <RangeField
          label={t('White (m)')}
          min={0}
          max={top}
          step={0.5}
          value={settings.high}
          onChange={e => set({ high: Math.max(numberOf(e), settings.low) })}
        />
      </div>
      <Segmented
        label={t('Fit')}
        value={settings.fit}
        options={[
          { value: 'stretch', label: t('Stretch'), hint: t('The whole image covers the scene') },
          { value: 'crop', label: t('Crop'), hint: t('Keeps the image’s shape, centred') },
        ]}
        onChange={fit => set({ fit })}
      />
      <RangeField
        label={t('Smooth')}
        min={0}
        max={3}
        step={1}
        value={settings.smooth}
        onChange={e => set({ smooth: numberOf(e) })}
      />
      <ApplyBar
        busy={busy}
        canApply={!!image}
        onApply={() => {
          close();
          void perform({ type: 'applyGenerate' });
        }}
        onCancel={() => {
          close();
          void perform({ type: 'cancelGenerate' });
        }}
      />
    </div>
  );
};

const BaseForm: React.FC<Props & { busy: boolean; close(): void }> = ({
  state,
  perform,
  busy,
  close,
}) => {
  const [amount, setAmount] = useState(2);
  const [moveItems, setMoveItems] = useState(true);
  return (
    <div className={styles.layerEditor}>
      <p className={styles.text}>
        {t(
          "Lifts all the ground, so you can dig ponds and valleys down to 0 m: nothing is walkable below that. The scene's outer edge still meets its neighbours at 0 when the edge lock is on.",
        )}
      </p>
      <RangeField
        label={t('Raise by (m)')}
        min={0.5}
        max={Math.max(1, Math.floor(state.maxHeight / 2))}
        step={0.5}
        value={amount}
        onChange={e => setAmount(numberOf(e))}
      />
      <CheckboxField
        label={t("Move the scene's items up too")}
        checked={moveItems}
        onChange={e => setMoveItems(e.target.checked)}
      />
      <ApplyBar
        busy={busy}
        onApply={() => {
          close();
          void perform({ type: 'raiseBase', amount, moveItems });
        }}
        onCancel={close}
      />
    </div>
  );
};

/** Hills, heightmap import and export, and raising the base level, each as a form. */
export const GenerateMore: React.FC<Props & { busy: boolean }> = props => {
  const [form, setForm] = useState<Form>(null);
  const close = () => setForm(null);
  const { state, perform } = props;

  return (
    <section className={styles.section}>
      {form === null && (
        <div className={styles.buttons}>
          <Button
            variant="secondary"
            size="sm"
            disabled={props.busy}
            onClick={() => setForm('hills')}
          >
            {t('Hills…')}
          </Button>
          <Button
            variant="secondary"
            size="sm"
            disabled={props.busy}
            onClick={() => setForm('heightmap')}
          >
            {t('Import heightmap…')}
          </Button>
          <Button
            variant="secondary"
            size="sm"
            disabled={props.busy}
            onClick={() => setForm('base')}
          >
            {t('Raise base level…')}
          </Button>
          <Hint label={t('Saves the heights as a 16-bit greyscale PNG that imports back exactly')}>
            <Button
              variant="secondary"
              size="sm"
              disabled={props.busy}
              onClick={() => void perform({ type: 'exportHeightmap' })}
            >
              {t('Export 16-bit PNG')}
            </Button>
          </Hint>
        </div>
      )}
      {form === 'hills' && (
        <HillsForm
          {...props}
          close={close}
        />
      )}
      {form === 'heightmap' && (
        <HeightmapForm
          {...props}
          close={close}
        />
      )}
      {form === 'base' && (
        <BaseForm
          {...props}
          close={close}
        />
      )}
      {form === null ? (
        <p className={styles.hint}>
          {t("Make new ground for the whole scene. You see it in the viewport before it's kept.")}
        </p>
      ) : (
        state.generating && (
          <p className={styles.hint}>
            {t(
              'Apply keeps what the viewport shows (Ctrl+Z undoes it); Cancel puts the old ground back.',
            )}
          </p>
        )
      )}
    </section>
  );
};
