import { engine } from '@dcl/sdk/ecs';

import { bus } from './bus';

/**
 * Tells the host when what it asked for before is on screen. A busy computer can take any number
 * of the host's frames to get there, so the host can't tell by itself.
 */

/** In the first the systems do what was asked, and by the last the engine has drawn it. */
const FRAMES = 3;

const waiting: { id: number; frames: number }[] = [];

export function setupDrawn(): void {
  engine.addSystem(() => {
    for (const query of waiting) query.frames--;
    while (waiting.length && waiting[0].frames <= 0) {
      bus.postToPage({ kind: 'drawn', id: waiting.shift()!.id });
    }
  });
}

export function answerWhenDrawn(id: number): void {
  waiting.push({ id, frames: FRAMES });
}
