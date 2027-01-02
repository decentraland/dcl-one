import { type MouseEvent, useCallback } from 'react';
import Spinner from '/@/atoms/Spinner';
import Text from '/@/atoms/Text';

import { t } from '/@/modules/store/translation/utils';

import { Dropdown } from '../Dropdown';
import { CardAction } from './CardAction';
import { PublishBadge } from './PublishBadge';

import type { Props } from './types';

import './styles.css';

/** A scene or template card (Figma `scene-card` and `template-card`). */
export function ProjectCard({
  title,
  description,
  imageUrl,
  videoUrl,
  content,
  dropdownOptions,
  action,
  width = 256,
  height = 240,
  publishStatus,
  onClick,
  status,
  'data-testid': dataTestId,
}: Props) {
  const handleMouseEnterVideo = useCallback(
    ({ currentTarget: video }: React.MouseEvent<HTMLVideoElement>) => {
      video.muted = true;
      video.play();
    },
    [],
  );

  const handleMouseLeaveVideo = useCallback(
    ({ currentTarget: video }: React.MouseEvent<HTMLVideoElement>) => {
      // load() rather than pause + rewind: it is what brings the poster back.
      video.load();
    },
    [],
  );

  return (
    <div
      className="ProjectCard"
      data-testid={dataTestId}
      onClick={onClick}
      style={{ width: `${width}px`, height: `${height}px` }}
    >
      <Overlay status={status} />
      <div className="thumbnail">
        {videoUrl ? (
          <video
            className="video"
            src={videoUrl}
            poster={imageUrl}
            onMouseEnter={handleMouseEnterVideo}
            onMouseLeave={handleMouseLeaveVideo}
          />
        ) : (
          <div
            className="image"
            style={imageUrl ? { backgroundImage: `url(${imageUrl})` } : {}}
          />
        )}
        {publishStatus && (
          <div className="badge">
            <PublishBadge status={publishStatus} />
          </div>
        )}
      </div>
      <div className="info">
        <div className="title">
          <Text variant="h6">{title}</Text>
          {action ? (
            <div className="action">
              <CardAction {...action} />
            </div>
          ) : (
            !!dropdownOptions?.length && (
              <div className="action">
                <Dropdown
                  label={t('menu.options_for', { name: title })}
                  options={dropdownOptions}
                  variant="filled"
                />
              </div>
            )
          )}
        </div>
        {description && (
          <p
            className="description"
            title={description}
          >
            {description}
          </p>
        )}
        {content && <div className="content">{content}</div>}
      </div>
    </div>
  );
}

function Overlay({ status }: { status: Props['status'] }) {
  const handleClick = useCallback((e: MouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
  }, []);

  if (status !== 'loading') return null;

  return (
    <div
      className="Overlay"
      onClick={handleClick}
    >
      <Spinner
        ring="wide"
        role="progressbar"
        size={40}
        color="primary"
      />
      {t('scene_list.loading')}
    </div>
  );
}
