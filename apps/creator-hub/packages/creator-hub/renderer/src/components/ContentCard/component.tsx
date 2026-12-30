import { memo, useId, type PropsWithChildren } from 'react';
import { OpenInNewIcon } from '/@/atoms/icons-material';
import Text from '/@/atoms/Text';

import { CardAction } from '../ProjectCard';
import type { Props } from './types';

import styles from './component.module.css';

/** Figma scene-card, template-card, learn-video-card and learn-and-more-card. */
export const ContentCard = memo(function ContentCard({
  title,
  description,
  imageUrl,
  videoUrl,
  icon,
  meta,
  action,
  external,
  onClick,
}: Props) {
  const gradientId = useId();

  return (
    <div
      className={styles.card}
      data-doc={icon ? '' : undefined}
    >
      {icon ? (
        <div
          className={styles.icon}
          style={{ fill: `url("#${gradientId}")` }}
        >
          <svg
            className={styles.gradient}
            aria-hidden
            focusable="false"
          >
            <defs>
              <linearGradient
                id={gradientId}
                x1="0"
                y1="0"
                x2="0"
                y2="1"
              >
                <stop offset="0" />
                <stop offset="1" />
              </linearGradient>
            </defs>
          </svg>
          {icon}
        </div>
      ) : (
        <div className={styles.thumbnail}>
          {videoUrl ? (
            <video
              src={videoUrl}
              poster={imageUrl}
              muted
              loop
            />
          ) : (
            <div
              className={styles.image}
              style={imageUrl ? { backgroundImage: `url(${imageUrl})` } : undefined}
            />
          )}
        </div>
      )}
      <div className={styles.info}>
        <div className={styles.titleRow}>
          <Text
            variant="subtitle2"
            as="h6"
            className={styles.title}
          >
            {/* Its hit area is the whole card (::before), so the action button beside it is not nested in it. */}
            <button
              type="button"
              className={styles.open}
              title={title}
              onClick={onClick}
            >
              {title}
            </button>
          </Text>
          {action && (
            <CardAction
              {...action}
              className={styles.action}
            />
          )}
          {external && <OpenInNewIcon className={styles.external} />}
        </div>
        {description && (
          <p
            className={styles.description}
            title={description}
          >
            {description}
          </p>
        )}
        {meta && <div className={styles.meta}>{meta}</div>}
      </div>
    </div>
  );
});

/** The cards of a page section, as many to a row as fit. */
export function ContentCardGrid({ children }: PropsWithChildren) {
  return <div className={styles.grid}>{children}</div>;
}
