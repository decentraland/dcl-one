import React, { createContext, useContext, useEffect, useRef, useState } from 'react';

import styles from './Overlay.module.css';

/** What a tile shows while pointed at: a picture and one short line. */
export type Preview = { id: string; art: React.ReactNode; line: string };

const PreviewContext = createContext<(preview: Preview | null) => void>(() => {});

/** Holds the preview the card's tiles ask for, and draws it under the card. */
export const usePreviewSlot = () => {
  const [preview, setPreview] = useState<Preview | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const show = (next: Preview | null) => {
    clearTimeout(timer.current);
    // A pointer passing over the tiles on its way somewhere shouldn't flash pictures.
    if (next) timer.current = setTimeout(() => setPreview(next), 250);
    else setPreview(null);
  };
  return { preview, show, Provider: PreviewContext.Provider };
};

/** Handlers that show `preview` while the element is hovered or focused. */
export const usePreview = () => {
  const show = useContext(PreviewContext);
  return (preview: Preview) => ({
    onMouseEnter: () => show(preview),
    onMouseLeave: () => show(null),
    onFocus: () => show(preview),
    onBlur: () => show(null),
  });
};

export const PreviewSlot: React.FC<{ preview: Preview | null }> = ({ preview }) =>
  preview ? (
    <div
      key={preview.id}
      className={styles.hoverPreview}
      aria-hidden="true"
    >
      <div className={styles.hoverArt}>{preview.art}</div>
      <span>{preview.line}</span>
    </div>
  ) : null;
