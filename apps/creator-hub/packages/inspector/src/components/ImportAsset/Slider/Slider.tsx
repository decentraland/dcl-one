import { useCallback, useEffect, useMemo, useState } from 'react';

import { t } from '../../../lib/i18n';
import { Error } from '../Error';
import { Button } from '../../Button';
import Spinner from '@atoms/Spinner';
import { ModalTitleBar } from '../../Modal';
import { Message, MessageType } from '../../ui/Message';
import { MAX_TEXTURE_SIZE } from '../textures';
import { isModelAsset, type Asset } from '../types';
import { determineAssetType, formatFileName, importPathKey } from '../utils';
import { AssetSlides } from './AssetSlides';
import { useSliderAssets } from './useSliderAssets';
import type { AssetWithEmote, PropTypes, ReportedThumbnails } from './types';

import './Slider.css';

// Each model preview is a frame with a WebGL context of its own, and the browser keeps only a few
// alive at once, so a dialog with many models loads them a few at a time.
const MAX_LIVE_PREVIEWS = 6;

const isModel = (asset: Asset) => determineAssetType(asset.extension) === 'Models';

/**
 * What the import will do to the textures that break the size constraints, or nothing to say.
 * Shown beside the import button: importing is how the user agrees to it.
 */
export function textureResizeNotice(assets: Asset[], downloadMb?: number): string | undefined {
  const models = assets.filter($ => isModelAsset($) && !!$.textureIssues?.length);
  if (!models.length) return undefined;
  const textures = models.reduce(
    (count, $) => count + (isModelAsset($) ? ($.textureIssues?.length ?? 0) : 0),
    0,
  );
  const values = { textures, models: models.length, max: MAX_TEXTURE_SIZE };
  const notice =
    assets.length === 1
      ? t(
          '{textures, plural, one {# texture} other {# textures}} of this model will be resized on import: each side of a texture must be a power of two, {max} px at most.',
          values,
        )
      : t(
          '{textures, plural, one {# texture} other {# textures}} of {models, plural, one {# model} other {# models}} will be resized on import: each side of a texture must be a power of two, {max} px at most.',
          values,
        );
  if (!downloadMb) return notice;
  return `${notice} ${t('The import first downloads the optimizer tools (about {downloadMb} MB).', { downloadMb })}`;
}

enum ImportStep {
  UPLOAD = 'upload',
  CONFIRM = 'confirm',
}

export function Slider({
  assets,
  onSubmit,
  onCancel,
  isNameAvailable,
  isImporting = false,
  textureToolsDownloadMb,
}: PropTypes) {
  const {
    assets: uploadedAssets,
    setAssets: setUploadedAssets,
    isChecking,
  } = useSliderAssets(assets);
  const [slide, setSlide] = useState(0);
  // Previews are told apart by their file, not its name: two files of one import can share a name.
  const [reportedThumbnails, setReportedThumbnails] = useState<ReportedThumbnails>(new Map());
  const [step, setStep] = useState<ImportStep>(ImportStep.UPLOAD);
  const [startedPreviews, setStartedPreviews] = useState<ReadonlySet<File>>(new Set());
  const [awaitingEmotes, setAwaitingEmotes] = useState(false);

  // Starts the next model previews as the running ones report back: avatar animations first,
  // since the import waits for theirs, then the slide on screen. A started preview stays started:
  // pausing one would throw its work away.
  useEffect(() => {
    setStartedPreviews(started => {
      const models = uploadedAssets.filter(isModel);
      const current = uploadedAssets[slide];
      const rank = (asset: AssetWithEmote) => (asset.isEmote ? 2 : 0) + (asset === current ? 1 : 0);
      const waiting = models.filter($ => !started.has($.blob)).sort((a, b) => rank(b) - rank(a));
      let live = models.filter($ => started.has($.blob) && !reportedThumbnails.has($.blob)).length;
      const next = new Set(started);
      for (const { blob } of waiting) {
        if (live >= MAX_LIVE_PREVIEWS) break;
        next.add(blob);
        live++;
      }
      return next.size === started.size ? started : next;
    });
  }, [uploadedAssets, slide, reportedThumbnails]);

  const isPreviewQueued = useCallback(
    (asset: Asset) => !startedPreviews.has(asset.blob),
    [startedPreviews],
  );

  // By `importPathKey`: the files that would replace one of the scene, or one another.
  const invalidNames = useMemo(() => {
    const all = new Set<string>();
    const invalid = new Set<string>();

    for (const asset of uploadedAssets) {
      const key = importPathKey(asset);
      if (all.has(key) || !isNameAvailable(asset, formatFileName(asset))) {
        invalid.add(key);
      } else {
        all.add(key);
      }
    }

    return invalid;
  }, [uploadedAssets, isNameAvailable]);

  const submit = useCallback(() => {
    onSubmit(
      uploadedAssets.map($ => ({
        ...$,
        thumbnail: reportedThumbnails.get($.blob),
      })),
    );
  }, [uploadedAssets, reportedThumbnails, onSubmit]);

  // The asset explorer draws a thumbnail for every model imported without one, except an avatar
  // animation: its picture can only come from its preview here. So the import waits for those
  // previews and for no other; each reports back, with a picture or without, within its deadline.
  const emotesPending = uploadedAssets.some($ => $.isEmote && !reportedThumbnails.has($.blob));

  const handleSubmit = useCallback(() => {
    if (emotesPending) setAwaitingEmotes(true);
    else submit();
  }, [emotesPending, submit]);

  useEffect(() => {
    if (!awaitingEmotes || emotesPending) return;
    setAwaitingEmotes(false);
    submit();
  }, [awaitingEmotes, emotesPending, submit]);

  const handleConfirmImport = useCallback(() => {
    if (invalidNames.size > 0) {
      setStep(ImportStep.CONFIRM);
    } else {
      handleSubmit();
    }
  }, [invalidNames, handleSubmit]);

  const handleScreenshot = useCallback(
    (file: Asset) => (thumbnail?: string) => {
      const { blob } = file;
      setReportedThumbnails(prev => (prev.has(blob) ? prev : new Map(prev).set(blob, thumbnail)));
    },
    [],
  );

  const handleNameChange = useCallback(
    (fileIdx: number) => (newName: string) => {
      setUploadedAssets(prev =>
        prev.map((asset, i) => (i === fileIdx ? { ...asset, name: newName } : asset)),
      );
    },
    [setUploadedAssets],
  );

  const resizeNotice = useMemo(
    () => textureResizeNotice(uploadedAssets, textureToolsDownloadMb),
    [uploadedAssets, textureToolsDownloadMb],
  );

  const manyAssets = uploadedAssets.length > 1;
  const importText = `Import${manyAssets ? ` all (${uploadedAssets.length})` : ''}`;

  const isNameUnique = useCallback(
    (asset: Asset) => !invalidNames.has(importPathKey(asset)),
    [invalidNames],
  );

  const invalidAssets = useMemo(() => {
    return uploadedAssets
      .filter(asset => invalidNames.has(importPathKey(asset)))
      .map(asset => ({
        ...asset,
        error: { type: 'name' },
      })) as Asset[];
  }, [uploadedAssets, invalidNames]);

  const invalidAssetsErrorMessage =
    invalidAssets.length > 1
      ? t('These assets already exist in your Assets folder')
      : t('This asset already exists in your Assets folder');

  // The files are being checked for avatar animations, one model at a time. The dialog is already
  // open, so it says so: with many models this takes a while, and Cancel ends the checks.
  if (isChecking) {
    return (
      <Waiting
        text={t('Checking files…')}
        onCancel={onCancel}
      />
    );
  }

  const isWaiting = isImporting || awaitingEmotes;

  return (
    <>
      {isWaiting && (
        <Waiting
          text={t('Importing…')}
          onCancel={isImporting ? undefined : onCancel}
        />
      )}
      {/* The slides stay mounted, out of sight, while another view is shown: a preview that was
          unmounted would start over when the slides come back (Back, a failed import), without
          the ones that reported counting against `MAX_LIVE_PREVIEWS`. */}
      <div
        className="SliderView"
        hidden={isWaiting || step !== ImportStep.UPLOAD}
      >
        <ModalTitleBar
          title={t('Import Assets')}
          onClose={onCancel}
        />
        <div className="Slider ModalBody">
          <AssetSlides
            uploadedAssets={uploadedAssets}
            currentSlide={slide}
            onSlideChange={setSlide}
            onScreenshot={handleScreenshot}
            isPreviewQueued={isPreviewQueued}
            onNameChange={handleNameChange}
            isNameUnique={isNameUnique}
          />
          {/* The files were validated before this dialog opened, and the import waits for no
              preview but an avatar animation's (`emotesPending`): a model imported before its
              preview answered gets its thumbnail from the asset explorer. */}
          <Message
            className="texture-notice"
            type={MessageType.WARNING}
            text={resizeNotice}
          />
          <div className="ModalActions">
            <Button
              variant="secondary"
              size="lg"
              onClick={onCancel}
            >
              {t('Cancel')}
            </Button>
            <Button
              variant="primary"
              size="lg"
              onClick={handleConfirmImport}
            >
              {importText}
            </Button>
          </div>
        </div>
      </div>
      {step === ImportStep.CONFIRM && !isWaiting && (
        <Error
          assets={invalidAssets}
          errorMessage={t('Replace assets?')}
          description={invalidAssetsErrorMessage}
          primaryAction={{ name: t('Replace'), onClick: handleSubmit }}
          secondaryAction={{ name: t('Back'), onClick: () => setStep(ImportStep.UPLOAD) }}
        />
      )}
    </>
  );
}

/**
 * The dialog while it only waits: the loading state of the design, without a title bar. A wait
 * that can still be called off offers Cancel.
 */
function Waiting({ text, onCancel }: { text: string; onCancel?: () => void }) {
  return (
    <div className="ModalBody ModalBody--message">
      <div className="ModalLoading">
        <Spinner size={34} />
        <p>{text}</p>
        {onCancel && (
          <Button
            variant="secondary"
            size="lg"
            onClick={onCancel}
          >
            {t('Cancel')}
          </Button>
        )}
      </div>
    </div>
  );
}
