import { EngineInfo, InputAction, PointerEventType, Schemas, engine, inputSystem } from '@dcl/sdk/ecs';

// Paired with scene_runner::same_frame_probe. Only the exact local diagnostic portable has these properties.
const Tick = engine.defineComponent('dcl::local-locomotion-phase-tick-v2', {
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
});

const Candidate = engine.defineComponent('dcl::local-locomotion-phase-candidate-v2', {
  generation: Schemas.Int,
  frame: Schemas.Int,
  job: Schemas.Int,
  edge: Schemas.Int,
  actionTimestamp: Schemas.Int,
  meanZ: Schemas.Double,
  stockZ: Schemas.Double,
  pulseStartEdge: Schemas.Int,
  pulseStartActionTimestamp: Schemas.Int,
});

export type PhaseTick = NonNullable<ReturnType<typeof Tick.getOrNull>>;
export type CandidateIdentity = Pick<PhaseTick, 'generation' | 'frame' | 'job' | 'edge' | 'actionTimestamp' | 'pulseStartEdge' | 'pulseStartActionTimestamp'>;

export function currentPhaseTick(): PhaseTick | null {
  const tick = Tick.getOrNull(engine.RootEntity);
  const frame = EngineInfo.getOrNull(engine.RootEntity)?.frameNumber;
  return tick && tick.job > 0 && tick.frame === frame ? tick : null;
}

export function admissiblePhaseInput(previousHeld: boolean, held: boolean, step: number, advance: number): PhaseTick | null {
  const tick = currentPhaseTick();
  if (!tick || tick.edge <= 0 || !Number.isFinite(step) || !Number.isFinite(advance) ||
      !(step > 0 && step <= 0.25) || !Number.isFinite(tick.step) || Math.abs(step - tick.step) > 1e-6 ||
      Math.abs(step - advance) > 1e-6 || (tick.down !== 0 && tick.down !== 1) ||
      !Number.isFinite(tick.offsetLo) ||
      !Number.isFinite(tick.offsetHi) || tick.offsetLo < 0 || tick.offsetLo > tick.offsetHi ||
      tick.offsetHi > step || tick.offsetHi - tick.offsetLo > 0.002) return null;
  if (tick.pulseStartEdge !== 0) {
    const down = inputSystem.getInputCommand(InputAction.IA_FORWARD, PointerEventType.PET_DOWN);
    const up = inputSystem.getInputCommand(InputAction.IA_FORWARD, PointerEventType.PET_UP);
    if (previousHeld || held || tick.down !== 0 || !down || !up ||
        tick.pulseStartEdge < 0 || tick.pulseStartEdge >= tick.edge ||
        down.timestamp !== tick.pulseStartActionTimestamp || up.timestamp !== tick.actionTimestamp ||
        down.timestamp >= up.timestamp || down.tickNumber !== up.tickNumber ||
        !Number.isFinite(tick.pulseStartOffsetLo) || !Number.isFinite(tick.pulseStartOffsetHi) ||
        tick.pulseStartOffsetLo < 0 || tick.pulseStartOffsetHi < tick.pulseStartOffsetLo ||
        tick.pulseStartOffsetHi - tick.pulseStartOffsetLo > 0.002 || tick.pulseStartOffsetHi >= tick.offsetLo) return null;
    return tick;
  }
  if (previousHeld === held || Boolean(tick.down) !== held) return null;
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
    pulseStartEdge: id.pulseStartEdge, pulseStartActionTimestamp: id.pulseStartActionTimestamp,
  });
}
