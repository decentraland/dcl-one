import { EngineInfo, InputAction, PointerEventType, Schemas, engine, inputSystem } from '@dcl/sdk/ecs';

// Paired with scene_runner::same_frame_probe. Only the exact local diagnostic portable has these properties.
const Tick = engine.defineComponent('dcl::local-locomotion-phase-tick-v3', {
  generation: Schemas.Int,
  frame: Schemas.Int,
  job: Schemas.Int,
  edge: Schemas.Int,
  actionTimestamp: Schemas.Int,
  down: Schemas.Int,
  offsetLo: Schemas.Double,
  offsetHi: Schemas.Double,
  step: Schemas.Double,
  ackFrame: Schemas.Int,
  ackJob: Schemas.Int,
  ackEdge: Schemas.Int,
  ackApplied: Schemas.Int,
  ackRequestedZ: Schemas.Double,
  pulseStartEdge: Schemas.Int,
  pulseStartActionTimestamp: Schemas.Int,
  pulseStartOffsetLo: Schemas.Double,
  pulseStartOffsetHi: Schemas.Double,
  deferred: Schemas.Int,
});

const Candidate = engine.defineComponent('dcl::local-locomotion-phase-candidate-v3', {
  generation: Schemas.Int,
  frame: Schemas.Int,
  job: Schemas.Int,
  edge: Schemas.Int,
  actionTimestamp: Schemas.Int,
  meanZ: Schemas.Double,
  stockZ: Schemas.Double,
  pulseStartEdge: Schemas.Int,
  pulseStartActionTimestamp: Schemas.Int,
  deferred: Schemas.Int,
});

export type PhaseTick = NonNullable<ReturnType<typeof Tick.getOrNull>>;
export type CandidateIdentity = Pick<PhaseTick, 'generation' | 'frame' | 'job' | 'edge' | 'actionTimestamp' | 'pulseStartEdge' | 'pulseStartActionTimestamp' | 'deferred'>;

export function currentPhaseTick(): PhaseTick | null {
  const tick = Tick.getOrNull(engine.RootEntity);
  const frame = EngineInfo.getOrNull(engine.RootEntity)?.frameNumber;
  return tick && tick.job > 0 && tick.frame === frame ? tick : null;
}

let observedPulse: { frame: number, generation: number, job: number, downStamp: number, upStamp: number } | undefined;

export function admissiblePhaseInput(previousHeld: boolean, held: boolean, step: number, advance: number): PhaseTick | null {
  const previous = observedPulse;
  observedPulse = undefined;
  const tick = currentPhaseTick();
  if (!tick) return null;
  const down = inputSystem.getInputCommand(InputAction.IA_FORWARD, PointerEventType.PET_DOWN);
  const up = inputSystem.getInputCommand(InputAction.IA_FORWARD, PointerEventType.PET_UP);
  if (!previousHeld && !held && down && up && down.timestamp < up.timestamp && down.tickNumber === up.tickNumber) {
    observedPulse = { frame: tick.frame, generation: tick.generation, job: tick.job, downStamp: down.timestamp, upStamp: up.timestamp };
  }
  if ((tick.deferred !== 0 && tick.deferred !== 1) || tick.edge <= 0 || !Number.isFinite(step) || !Number.isFinite(advance) ||
      !(step > 0 && step <= 0.25) || !Number.isFinite(tick.step) || Math.abs(step - tick.step) > 1e-6 ||
      Math.abs(step - advance) > 1e-6 || (tick.down !== 0 && tick.down !== 1) ||
      !Number.isFinite(tick.offsetLo) ||
      !Number.isFinite(tick.offsetHi) || tick.offsetLo < 0 || tick.offsetLo > tick.offsetHi ||
      tick.offsetHi > step || tick.offsetHi - tick.offsetLo > 0.002) return null;
  if (tick.pulseStartEdge !== 0) {
    const isDeferred = tick.deferred === 1;
    const pulse = isDeferred ? previous : observedPulse;
    if (previousHeld || held || tick.down !== 0 || !pulse ||
        (isDeferred && (down || up || pulse.frame + 1 !== tick.frame || pulse.job + 1 !== tick.job ||
          pulse.generation !== tick.generation)) ||
        tick.pulseStartEdge < 0 || tick.pulseStartEdge >= tick.edge ||
        pulse.downStamp !== tick.pulseStartActionTimestamp || pulse.upStamp !== tick.actionTimestamp ||
        !Number.isFinite(tick.pulseStartOffsetLo) || !Number.isFinite(tick.pulseStartOffsetHi) ||
        tick.pulseStartOffsetLo < 0 || tick.pulseStartOffsetHi < tick.pulseStartOffsetLo ||
        tick.pulseStartOffsetHi - tick.pulseStartOffsetLo > 0.002 || tick.pulseStartOffsetHi >= tick.offsetLo) return null;
    return tick;
  }
  if (tick.deferred !== 0 || previousHeld === held || Boolean(tick.down) !== held) return null;
  const action = held ? PointerEventType.PET_DOWN : PointerEventType.PET_UP;
  const opposite = held ? PointerEventType.PET_UP : PointerEventType.PET_DOWN;
  const command = inputSystem.getInputCommand(InputAction.IA_FORWARD, action);
  if (!command || command.timestamp !== tick.actionTimestamp ||
      inputSystem.getInputCommand(InputAction.IA_FORWARD, opposite) !== null) return null;
  return tick;
}

export function acceptedPhaseAck(tick: PhaseTick | null, candidate: CandidateIdentity): number | undefined {
  if (tick && tick.generation === candidate.generation && tick.frame > candidate.frame &&
      tick.ackFrame === candidate.frame && tick.ackJob === candidate.job && tick.ackEdge === candidate.edge &&
      tick.ackApplied === 1 && Number.isFinite(tick.ackRequestedZ)) return tick.ackRequestedZ;
  return undefined;
}

export function publishPhaseCandidate(id: CandidateIdentity, meanZ: number, stockZ: number): void {
  Candidate.createOrReplace(engine.RootEntity, {
    generation: id.generation, frame: id.frame, job: id.job, edge: id.edge,
    actionTimestamp: id.actionTimestamp, meanZ, stockZ,
    pulseStartEdge: id.pulseStartEdge, pulseStartActionTimestamp: id.pulseStartActionTimestamp, deferred: id.deferred,
  });
}
