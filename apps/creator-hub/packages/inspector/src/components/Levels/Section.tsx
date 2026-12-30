import React, { useId } from 'react';
import { GeneralRightArrow } from '@dcl/one-ui';

import styles from './Panel.module.css';

type Props = {
  title: string;
  count: number;
  /** What the title doesn't say. */
  hint?: string;
  isFolded: boolean;
  onFold: (isFolded: boolean) => void;
  /** Beside the title, for as long as it is needed. */
  note?: React.ReactNode;
  sectionRef?: React.Ref<HTMLElement>;
  children: React.ReactNode;
};

/** A part of the panel that can be folded. Its title stays in view while its cards scroll. */
export function Section(props: Props) {
  const { title, count, hint, isFolded, onFold, note, sectionRef, children } = props;
  const id = useId();
  return (
    <section
      ref={sectionRef}
      aria-label={title}
    >
      <div className={styles.sectionHead}>
        <button
          type="button"
          className={styles.fold}
          aria-expanded={!isFolded}
          aria-controls={id}
          onClick={() => onFold(!isFolded)}
        >
          <GeneralRightArrow
            size={12}
            aria-hidden
          />
          {title}
          <span className={styles.sectionFact}>{count}</span>
          {hint && <span className={styles.sectionFact}>{hint}</span>}
        </button>
        {note}
      </div>
      <div
        id={id}
        hidden={isFolded}
      >
        {!isFolded && children}
      </div>
    </section>
  );
}
