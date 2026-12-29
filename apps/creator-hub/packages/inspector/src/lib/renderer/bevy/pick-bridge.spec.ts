import { createEmitter } from '../../utils/emitter';
import type { Emitter } from '../../utils/emitter';

import { addGround } from '../../logic/ground';
import type { RendererEvents } from '../types';
import { createPickBridge } from './pick-bridge';

/**
 * The pick bridge turns agent-scene BroadcastChannel messages into `pick` events
 * on the renderer's emitter. Driven with a fake channel (no real
 * BroadcastChannel / engine), asserting the envelope filtering + event shape.
 */
describe('createPickBridge', () => {
  let events: Emitter<RendererEvents>;
  let picks: RendererEvents['pick'][];
  let commits: RendererEvents['gizmoCommit'][];
  let drags: RendererEvents['gizmoDrag'][];
  let commitEnds: number;
  let fakeChannel: {
    onmessage: ((ev: { data: unknown }) => void) | null;
    postMessage(data: unknown): void;
    posted: unknown[];
    close(): void;
    closed: boolean;
  };
  let disconnect: () => void;

  const emit = (data: unknown) => fakeChannel.onmessage?.({ data });

  beforeEach(() => {
    events = createEmitter<RendererEvents>();
    picks = [];
    commits = [];
    drags = [];
    commitEnds = 0;
    events.on('pick', e => picks.push(e));
    events.on('gizmoCommit', e => commits.push(e));
    events.on('gizmoDrag', e => drags.push(e));
    events.on('gizmoCommitEnd', () => {
      commitEnds++;
    });
    fakeChannel = {
      onmessage: null,
      posted: [],
      postMessage(data: unknown) {
        this.posted.push(data);
      },
      closed: false,
      close() {
        this.closed = true;
      },
    };
    disconnect = createPickBridge({ events, channel: fakeChannel });
  });

  afterEach(() => disconnect());

  describe('when the agent posts an entity pick', () => {
    it('should emit a pick for that entity', () => {
      emit({ to: 'page', msg: { kind: 'pick', entity: 512, shift: false, ctrl: false } });
      expect(picks).toHaveLength(1);
      expect(picks[0].target).toEqual({ kind: 'entity', entity: 512 });
      expect(picks[0].modifiers).toEqual({ multi: false });
    });

    it('should mark multi when shift or ctrl is held', () => {
      emit({ to: 'page', msg: { kind: 'pick', entity: 700, shift: true, ctrl: false } });
      expect(picks[0].modifiers.multi).toBe(true);
    });
  });

  describe('when the press became a drag', () => {
    it('should not pick what the drag started on', () => {
      disconnect();
      disconnect = createPickBridge({ events, channel: fakeChannel, isDrag: () => true });
      emit({ to: 'page', msg: { kind: 'pick', entity: 512, shift: false, ctrl: false } });
      expect(picks).toHaveLength(0);
    });
  });

  describe('when an isMultiSelect predicate is supplied (the host modifier state)', () => {
    it('should use the predicate over the agent flags', () => {
      // The agent can't read DOM modifiers, so its flags are always false; the
      // host's live modifier state decides. Predicate true → multi even though
      // the agent reported single.
      disconnect();
      let held = true;
      disconnect = createPickBridge({ events, channel: fakeChannel, isMultiSelect: () => held });

      emit({ to: 'page', msg: { kind: 'pick', entity: 512, shift: false, ctrl: false } });
      expect(picks.at(-1)?.modifiers.multi).toBe(true);

      held = false;
      emit({ to: 'page', msg: { kind: 'pick', entity: 512, shift: true, ctrl: true } });
      expect(picks.at(-1)?.modifiers.multi).toBe(false);
    });
  });

  describe('when the agent posts a clean miss (entity 0)', () => {
    it('should emit an empty pick (deselect)', () => {
      emit({ to: 'page', msg: { kind: 'pick', entity: 0, shift: false, ctrl: false } });
      expect(picks[0].target).toEqual({ kind: 'empty' });
    });
  });

  describe('when a worldToLocalPosition converter is supplied (nested children)', () => {
    it('should convert commit + preview positions to the local frame', () => {
      disconnect();
      // Fake converter: parent world offset of (10,0,10) for any entity.
      disconnect = createPickBridge({
        events,
        channel: fakeChannel,
        worldToLocalPosition: (_e, w) => ({ x: w.x - 10, y: w.y, z: w.z - 10 }),
      });

      emit({
        to: 'page',
        msg: {
          kind: 'gizmoCommit',
          transforms: [{ entity: 512, position: { x: 12, y: 1, z: 13 } }],
        },
      });
      expect(commits.at(-1)?.transforms[0].position).toEqual({ x: 2, y: 1, z: 3 });

      emit({
        to: 'page',
        msg: {
          kind: 'gizmoPreview',
          transforms: [{ entity: 512, position: { x: 12, y: 1, z: 13 } }],
        },
      });
      expect(drags.at(-1)?.transforms[0].position).toEqual({ x: 2, y: 1, z: 3 });
    });

    it('should leave rotation/scale-only transforms (no position) untouched', () => {
      disconnect();
      disconnect = createPickBridge({
        events,
        channel: fakeChannel,
        worldToLocalPosition: (_e, w) => ({ x: w.x - 10, y: w.y, z: w.z - 10 }),
      });
      emit({
        to: 'page',
        msg: { kind: 'gizmoCommit', transforms: [{ entity: 512, scale: { x: 2, y: 2, z: 2 } }] },
      });
      expect(commits.at(-1)?.transforms[0].position).toBeUndefined();
      expect(commits.at(-1)?.transforms[0].scale).toEqual({ x: 2, y: 2, z: 2 });
    });
  });

  describe('when the agent posts a gizmo drag', () => {
    it('should emit gizmoCommit with the transforms', () => {
      emit({
        to: 'page',
        msg: { kind: 'gizmoCommit', transforms: [{ entity: 512, position: { x: 1, y: 2, z: 3 } }] },
      });
      expect(commits).toHaveLength(1);
      expect(commits[0].transforms[0]).toMatchObject({
        entity: 512,
        position: { x: 1, y: 2, z: 3 },
      });
    });

    it('should stand a free drag on ground a tool provides, and leave other moves alone', () => {
      const remove = addGround({ heightAt: () => 4, raycast: () => null });
      const transforms = [{ entity: 512, position: { x: 1, y: 0, z: 3 } }];
      emit({ to: 'page', msg: { kind: 'gizmoCommit', transforms, onGround: true } });
      emit({ to: 'page', msg: { kind: 'gizmoPreview', transforms, onGround: true } });
      emit({ to: 'page', msg: { kind: 'gizmoCommit', transforms } });
      remove();
      expect(commits[0].transforms[0].position).toEqual({ x: 1, y: 4, z: 3 });
      expect(drags[0].transforms[0].position).toEqual({ x: 1, y: 4, z: 3 });
      expect(commits[1].transforms[0].position).toEqual({ x: 1, y: 0, z: 3 });
      // The agent's handle follows the preview onto the ground.
      expect(fakeChannel.posted).toEqual([{ to: 'scene', msg: { kind: 'gizmo-ground', lift: 4 } }]);
    });

    it('should keep a raised item as high above the ground as it stood', () => {
      const remove = addGround({ heightAt: x => (x < 2 ? 4 : 5), raycast: () => null });
      const at = (x: number) => [{ entity: 512, position: { x, y: 6, z: 3 } }];
      emit({ to: 'page', msg: { kind: 'gizmoPreview', transforms: at(1), onGround: true } });
      emit({ to: 'page', msg: { kind: 'gizmoCommit', transforms: at(3), onGround: true } });
      remove();
      expect(drags[0].transforms[0].position).toEqual({ x: 1, y: 6, z: 3 });
      expect(commits[0].transforms[0].position).toEqual({ x: 3, y: 7, z: 3 });
    });

    it('should emit gizmoCommitEnd', () => {
      emit({ to: 'page', msg: { kind: 'gizmoCommitEnd' } });
      expect(commitEnds).toBe(1);
    });
  });

  describe('envelope filtering', () => {
    it('should ignore scene-directed envelopes (our own / page→scene posts)', () => {
      emit({ to: 'scene', msg: { kind: 'pick', entity: 512, shift: false, ctrl: false } });
      emit({ to: 'scene', msg: { kind: 'gizmoCommitEnd' } });
      expect(picks).toHaveLength(0);
      expect(commitEnds).toBe(0);
    });

    it('should ignore unknown and malformed messages', () => {
      emit({ to: 'page', msg: { kind: 'other' } });
      emit({ to: 'page', msg: { kind: 'gizmoCommit' } }); // no transforms array
      emit({ to: 'page', msg: null });
      emit('garbage');
      emit(undefined);
      expect(picks).toHaveLength(0);
      expect(commits).toHaveLength(0);
    });
  });

  describe('disconnect', () => {
    it('should detach the listener and close the channel', () => {
      disconnect();
      expect(fakeChannel.onmessage).toBe(null);
      expect(fakeChannel.closed).toBe(true);
    });
  });
});
