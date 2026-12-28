// The reply text of one turn, shown while the CLI is still writing it.
//
// Claude sends each text block twice: in pieces as it is written, then whole. Each update sends
// all the text of the block so far under the block's id, so the chat sets the block instead of
// adding to it, and an update it missed leaves no gap.

/** Pieces arrive many times a second, and each update re-renders the chat: send them in batches. */
export const LIVE_TEXT_BATCH_MS = 50;

export class LiveText {
  private block = 0;
  private text = '';
  private sent = '';
  private timer: NodeJS.Timeout | undefined;

  /** `text` is all the text so far of `block`; empty drops the block. */
  constructor(private readonly send: (text: string, block: number) => void) {}

  /** Whether a block is being written: pieces of it are in, the whole of it is not. */
  get open(): boolean {
    return this.text !== '';
  }

  /** A new block starts. It takes the place of one that never completed (the CLI retried). */
  begin(): void {
    this.text = '';
  }

  append(piece: string): void {
    this.text += piece;
    this.timer ??= setTimeout(() => this.flush(), LIVE_TEXT_BATCH_MS);
  }

  /** The whole block, whether or not pieces of it were shown. */
  complete(text: string): void {
    this.text = text;
    this.close();
  }

  /** Something other than text comes next: remove a block that never completed. */
  drop(): void {
    this.complete('');
  }

  /** No more text is coming: keep a block that never completed, and return its text. */
  end(): string {
    const unfinished = this.text;
    this.close();
    return unfinished;
  }

  private close(): void {
    this.flush();
    this.block++;
    this.text = '';
    this.sent = '';
  }

  private flush(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.text === this.sent) return;
    this.sent = this.text;
    this.send(this.text, this.block);
  }
}
