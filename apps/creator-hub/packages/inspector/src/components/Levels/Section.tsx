import React, { useId, useRef } from 'react';
import { GeneralRightArrow } from '@dcl/one-ui';

import styles from './Panel.module.css';

type Props = {
  title: string;
  count: number;
  /** What the title doesn't say. It makes room for the note. */
  hint?: string;
  isFolded: boolean;
  onFold: (isFolded: boolean) => void;
  /** Beside the title, for as long as it is needed. */
  note?: React.ReactNode;
  sectionRef?: React.Ref<HTMLElement>;
  children: React.ReactNode;
};

/** A part of the panel that can be folded. Its title stays in view wherever the panel is. */
export function Section(props: Props) {
  const { title, count, hint, isFolded, onFold, note, sectionRef, children } = props;
  const id = useId();
  const head = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);

  const handleClick = () => {
    if (!isFolded && head.current && content.current) {
      const isBelow =
        content.current.getBoundingClientRect().top >
        head.current.getBoundingClientRect().bottom + 1;
      if (isBelow) return content.current.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
    onFold(!isFolded);
  };

  return (
    <section
      ref={sectionRef}
      className={styles.section}
      aria-label={title}
    >
      <div
        ref={head}
        className={styles.sectionHead}
      >
        <button
          type="button"
          className={styles.fold}
          aria-expanded={!isFolded}
          aria-controls={id}
          onClick={handleClick}
        >
          <GeneralRightArrow
            size={12}
            aria-hidden
          />
          {title}
          <span className={styles.sectionFact}>{count}</span>
          {hint && !note && <span className={styles.sectionFact}>{hint}</span>}
        </button>
        {note}
      </div>
      <div
        ref={content}
        id={id}
        hidden={isFolded}
      >
        {!isFolded && children}
      </div>
    </section>
  );
}
