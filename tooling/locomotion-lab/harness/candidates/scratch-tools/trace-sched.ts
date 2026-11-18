// Dispatch/reply schedule of a Bevy trace, shared by replay-check.ts and tracefit.ts.
//   Old traces (no `scene_sent` key): replies are the scene_tick = 1 frames and each tick is dispatched on the frame
//   after the previous reply (d = previous r + 1; the first reply's d is searched by the callers).
//   Traces with `scene_sent` (engine 42ab6b19c "show when the movement scene's replies miss their frame" and later;
//   since 8d13fcb88 the engine may dispatch again in the frame a late reply lands): the dispatch frames are the frames
//   with scene_sent != null, and a reply on frame r came from the dispatch on r - scene_reply_frames. A dispatch
//   whose reply the trace does not show (the frame records one reply only) replied by the next dispatch frame (the
//   scene was not in flight there); a later reply landing on that frame supersedes it, as in the engine.
//   `known` = the first reply's dispatch frame is recorded (callers skip the d0 search).
export function traceSchedule(frames: any[]) {
  const reply = frames.map((_: any, i: number) => i).filter((i: number) => frames[i].extra?.scene_tick === 1);
  const d: number[] = [], r: number[] = [];
  const hasSent = frames.some((f: any) => f.extra && 'scene_sent' in f.extra)
    && reply.every((i: number) => typeof frames[i].extra.scene_reply_frames === 'number');
  if (!hasSent) {
    let prev = -2;
    for (const ri of reply) { d.push(prev === -2 ? -1 : prev + 1); r.push(ri); prev = ri; }
    return { reply, d, r, known: false };
  }
  const sent = frames.map((_: any, i: number) => i).filter((i: number) => frames[i].extra?.scene_sent != null);
  const replyOf = new Map<number, number>();
  let pre = -1; // a reply dispatched before frame 0
  for (const ri of reply) {
    const di = ri - frames[ri].extra.scene_reply_frames;
    if (di < 0) pre = Math.max(pre, ri);
    else replyOf.set(di, ri);
  }
  if (pre >= 0) { d.push(-1); r.push(pre); }
  sent.forEach((di: number, k: number) => {
    // no visible reply: landed by the next dispatch frame (none: after the trace ends)
    const ri = replyOf.get(di) ?? (k + 1 < sent.length ? sent[k + 1] : frames.length);
    d.push(di); r.push(ri);
  });
  return { reply, d, r, known: true };
}
