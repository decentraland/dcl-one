// The reply text of one turn, shown while the CLI is still writing it.
//
// Claude sends each text block twice: in pieces as it is written, then whole. This shows the
// pieces, and when the whole block arrives adds only what is missing. Text whose block never
// completes (the CLI retried the request) is replaced by what comes next.

/** Pieces arrive many times a second, and each one sent re-renders the chat: send them in batches. */
export const LIVE_TEXT_BATCH_MS = 50;

export class LiveText {
  private shown = ''; // pieces received of the block being written
  private pending = '';
  private replaces = 0;
  private timer: NodeJS.Timeout | undefined;

  /** `replaces` is how many characters at the end of the text sent so far `text` takes the place of. */
  constructor(private readonly send: (text: string, replaces: number) => void) {}

  /** Whether a block is being written: pieces of it are in, the whole of it is not. */
  get open(): boolean {
    return this.shown !== '';
  }

  /** A new block starts: anything shown of one that never completed is dropped. */
  begin(): void {
    if (this.shown === '') return;
    this.flush();
    this.replaces = this.shown.length;
    this.shown = '';
  }

  append(piece: string): void {
    this.shown += piece;
    this.pending += piece;
    this.timer ??= setTimeout(() => this.flush(), LIVE_TEXT_BATCH_MS);
  }

  /** The whole block, whether or not pieces of it were shown. */
  complete(text: string): void {
    if (!text.startsWith(this.shown)) this.begin();
    this.append(text.slice(this.shown.length));
    this.shown = '';
    this.flush();
  }

  /** No more text is coming: keep what was shown of a block that never completed. */
  end(): void {
    this.flush();
    this.shown = '';
  }

  /** Send what is waiting now, so an event that follows keeps its place after the text. */
  flush(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.pending === '' && this.replaces === 0) return;
    const { pending, replaces } = this;
    this.pending = '';
    this.replaces = 0;
    this.send(pending, replaces);
  }
}
