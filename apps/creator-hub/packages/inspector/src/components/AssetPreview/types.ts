export interface Props {
  value: File;
  resources?: File[];
  /** Called exactly once per preview, without a value when no thumbnail could be produced. */
  onScreenshot: (value?: string) => void;
  onLoad?: () => void;
  isEmote?: boolean;
  /**
   * Holds a model's preview back: it loads nothing, and the wait for it has not started. Lets a
   * caller with many models show a few at a time.
   */
  queued?: boolean;
}
