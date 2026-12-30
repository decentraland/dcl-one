import React, { useCallback } from 'react';
import { useDrop } from 'react-dnd';
import { t } from '../../../../../lib/i18n';
import { cx } from '../../../../../lib/utils/cx';
import type { Entity } from '@dcl/ecs';
import { withSdk, type WithSdkProps } from '../../../../../hoc/withSdk';
import { useHasComponent } from '../../../../../hooks/sdk/useHasComponent';
import { useComponentInput } from '../../../../../hooks/sdk/useComponentInput';
import { type LocalAssetDrop, getNode } from '../../../../../lib/sdk/drag-drop';
import { useAppSelector } from '../../../../../redux/hooks';
import { selectAssetCatalog } from '../../../../../redux/app';
import { Block } from '../../../../Block';
import { TextField, CheckboxField, RangeField, InfoTooltip } from '../../../../ui';
import {
  fromVideoPlayer,
  toVideoPlayer,
  isValidInput,
  isVideo,
  isValidVolume,
} from '../../../VideoPlayerInspector/utils';

const DROP_TYPES = ['local-asset'];

export default React.memo(
  withSdk<WithSdkProps & { entity: Entity }>(({ sdk, entity }) => {
    const { VideoPlayer } = sdk.components;
    const files = useAppSelector(selectAssetCatalog);
    const hasVideoPlayer = useHasComponent(entity, VideoPlayer);

    const handleInputValidation = useCallback(
      ({ src }: { src: string }) => !!files && isValidInput(files, src),
      [files],
    );

    const { getInputProps, isValid } = useComponentInput(
      entity,
      VideoPlayer,
      fromVideoPlayer,
      toVideoPlayer,
      { validateInput: handleInputValidation, deps: [files] },
    );

    const handleDrop = useCallback(async (src: string) => {
      const { operations } = sdk;
      operations.updateValue(VideoPlayer, entity, { src });
      await operations.dispatch();
    }, []);

    const [{ isHover }, drop] = useDrop(
      () => ({
        accept: DROP_TYPES,
        drop: ({ value, context }: LocalAssetDrop, monitor) => {
          if (monitor.didDrop()) return;
          const node = context.tree.get(value)!;
          const model = getNode(node, context.tree, isVideo);
          if (model) void handleDrop(model.asset.src);
        },
        canDrop: ({ value, context }: LocalAssetDrop) => {
          const node = context.tree.get(value)!;
          return !!getNode(node, context.tree, isVideo);
        },
        collect: monitor => ({
          isHover: monitor.canDrop() && monitor.isOver(),
        }),
      }),
      [files],
    );

    const renderUrlInfo = useCallback(() => {
      return (
        <InfoTooltip
          text={t('Video URL or Video file to display in the Player.')}
          position="right center"
          link="https://docs.decentraland.org/creator/scenes-sdk7/media/video-playing"
        />
      );
    }, []);

    if (!hasVideoPlayer) return null;

    const playing = getInputProps('playing', e => e.target.checked);
    const loop = getInputProps('loop', e => e.target.checked);
    const volume = getInputProps('volume', e => e.target.value);

    return (
      <div className={cx({ hover: isHover })}>
        <Block
          label={
            <>
              {t('Path/URL')} {renderUrlInfo()}
            </>
          }
          ref={drop}
        >
          <TextField
            autoSelect
            type="text"
            {...getInputProps('src')}
            error={files && !isValid}
          />
        </Block>
        <Block label={t('Playback')}>
          <CheckboxField
            label={t('Start playing')}
            checked={!!playing.value}
            {...playing}
          />
          <CheckboxField
            label={t('Loop')}
            checked={!!loop.value}
            {...loop}
          />
        </Block>
        <Block
          className="volume"
          label={t('Volume')}
        >
          <RangeField
            {...volume}
            isValidValue={isValidVolume}
          />
        </Block>
      </div>
    );
  }),
);
