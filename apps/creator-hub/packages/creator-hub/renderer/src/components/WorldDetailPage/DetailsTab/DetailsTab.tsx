import { useRef, useState } from 'react';
import IconButton from '/@/atoms/IconButton';

import { SceneCategory, type WorldSettings } from '/@/lib/worlds';
import { t } from '/@/modules/store/translation/utils';

import { EditIcon } from '../../Icons';
import type { FieldError } from '../../LandDetailPage/DetailsTab/details';
import { DetailsField } from '../../LandDetailPage/DetailsTab/DetailsField';
import { ErrorText, Field, FieldTitle } from '../../LandDetailPage/DetailsTab/DetailsTab.styled';
import { Loader } from '../../Loader';
import { FieldSelect, OptionCheck, SelectOption } from '../FieldSelect';
import { useWorldSettings } from '../useWorldSettings';
import { useWorldSettingsDraft } from '../useWorldSettingsDraft';

import styles from './DetailsTab.module.css';

// What the worlds content server accepts for each text and for the thumbnail.
const TITLE_LIMITS = { min: 3, max: 100 };
const DESCRIPTION_LIMITS = { min: 3, max: 1000 };
const MAX_THUMBNAIL_BYTES = 1024 * 1024;
const MAX_CATEGORIES = 3;
const CATEGORIES = Object.values(SceneCategory);

type Draft = {
  title: string;
  description: string;
  categories: SceneCategory[];
  thumbnail?: string;
};

const toDraft = (settings: WorldSettings): Draft => ({
  title: settings.title ?? '',
  description: settings.description ?? '',
  categories: settings.categories ?? [],
});

const categoryLabel = (category: SceneCategory) =>
  t(`world_detail.details.categories_options.${category}`);

function changesOf(draft: Draft, saved: WorldSettings): Partial<WorldSettings> {
  const changes: Partial<WorldSettings> = {};
  if (draft.title !== (saved.title ?? '')) changes.title = draft.title;
  if (draft.description !== (saved.description ?? '')) changes.description = draft.description;
  if (draft.categories.join() !== (saved.categories ?? []).join())
    changes.categories = draft.categories.length ? draft.categories : null;
  if (draft.thumbnail) changes.thumbnail = draft.thumbnail;
  return changes;
}

/** The length the server counts: form data sends each line break as two characters. */
const sentLength = (value: string) => value.replace(/\r?\n/g, '\r\n').length;

function lengthError(
  changed: string | undefined,
  limits: { min: number; max: number },
): FieldError {
  if (changed === undefined) return null;
  const length = sentLength(changed);
  return length < limits.min || length > limits.max
    ? { key: 'world_detail.details.length', ...limits }
    : null;
}

/** The errors of the texts a save would send: one left as it is stored has none. */
function errorsOf(draft: Draft, saved: WorldSettings) {
  const { title, description } = changesOf(draft, saved);
  return {
    name: lengthError(title, TITLE_LIMITS),
    description: lengthError(description, DESCRIPTION_LIMITS),
  };
}

function DetailsForm({ worldName, saved }: { worldName: string; saved: WorldSettings }) {
  const fileInput = useRef<HTMLInputElement>(null);
  const [thumbnailTooLarge, setThumbnailTooLarge] = useState(false);
  const [draft, setDraft] = useWorldSettingsDraft({
    worldName,
    saved,
    toDraft,
    changesOf,
    valid: current => Object.values(errorsOf(current, saved)).every(error => !error),
    onLeave: () => setThumbnailTooLarge(false),
  });
  const errors = errorsOf(draft, saved);

  const pickThumbnail = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;
    event.target.value = '';
    const tooLarge = file.size > MAX_THUMBNAIL_BYTES;
    setThumbnailTooLarge(tooLarge);
    if (tooLarge) return;
    const reader = new FileReader();
    reader.onload = () => setDraft(current => ({ ...current, thumbnail: reader.result as string }));
    reader.readAsDataURL(file);
  };

  const thumbnail = draft.thumbnail ?? saved.thumbnail;

  return (
    <div className={styles.columns}>
      <div className={styles.form}>
        <DetailsField
          label={t('world_detail.details.name')}
          value={draft.title}
          max={TITLE_LIMITS.max}
          error={errors.name}
          placeholder={t('land_detail.details.name_placeholder')}
          multiline="single"
          onChange={title => setDraft(current => ({ ...current, title }))}
        />
        <DetailsField
          label={t('world_detail.details.description')}
          value={draft.description}
          length={sentLength(draft.description)}
          max={DESCRIPTION_LIMITS.max}
          error={errors.description}
          placeholder={t('world_detail.details.description_placeholder')}
          multiline="multi"
          onChange={description => setDraft(current => ({ ...current, description }))}
        />
        <Field>
          <FieldTitle as="span">{t('world_detail.details.categories')}</FieldTitle>
          <FieldSelect<SceneCategory>
            multiple
            value={draft.categories}
            aria-label={t('world_detail.details.categories')}
            menuClassName={styles.menu}
            renderValue={selected => selected.map(categoryLabel).join(', ')}
            onChange={categories => setDraft(current => ({ ...current, categories }))}
          >
            {CATEGORIES.map(category => (
              <SelectOption
                key={category}
                value={category}
                label={categoryLabel(category)}
                disabled={
                  draft.categories.length >= MAX_CATEGORIES && !draft.categories.includes(category)
                }
              >
                <OptionCheck checked={draft.categories.includes(category)} />
                {categoryLabel(category)}
              </SelectOption>
            ))}
          </FieldSelect>
        </Field>
      </div>
      <div className={styles.thumbnailColumn}>
        <h3 className={styles.thumbnailTitle}>{t('world_detail.details.thumbnail')}</h3>
        <p className={styles.thumbnailHint}>{t('world_detail.details.thumbnail_hint')}</p>
        {thumbnailTooLarge && (
          <ErrorText role="alert">{t('world_detail.details.thumbnail_too_large')}</ErrorText>
        )}
        <div className={styles.thumbnailBox}>
          {thumbnail ? (
            <img
              src={thumbnail}
              alt={t('world_detail.details.thumbnail')}
            />
          ) : (
            <div className={styles.noImage}>{t('world_detail.details.no_image')}</div>
          )}
          <IconButton
            className={styles.editButton}
            aria-label={t('world_detail.details.change_thumbnail')}
            onClick={() => fileInput.current?.click()}
          >
            <EditIcon />
          </IconButton>
          <input
            ref={fileInput}
            type="file"
            accept="image/png,image/jpeg"
            hidden
            onChange={pickThumbnail}
          />
        </div>
      </div>
    </div>
  );
}

/** The World's name, description, categories and thumbnail, saved off-chain from the shell's SAVE. */
export function DetailsTab({ worldName }: { worldName: string }) {
  const settings = useWorldSettings(worldName);
  if (settings === 'failed') return null;
  if (settings === 'loading') return <Loader size={70} />;
  return (
    <DetailsForm
      worldName={worldName}
      saved={settings}
    />
  );
}
