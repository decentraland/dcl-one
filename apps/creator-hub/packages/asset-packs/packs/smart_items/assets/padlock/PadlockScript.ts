import type { Entity } from '@dcl/sdk/ecs';
import {
  engine,
  Transform,
  GltfContainer,
  AudioSource,
  pointerEventsSystem,
  InputAction,
  ColliderLayer,
  Name,
} from '@dcl/sdk/ecs';
import { Quaternion, Vector3 } from '@dcl/sdk/math';
import { getActionEvents } from '@dcl/asset-packs/dist/events';

/**
 * @event unlock
 */
export class PadlockScript {
  private wheels: Entity[] = [];
  // Reactions subscribe here (via getAllScriptInstances + onEvent); onSolve() fans out to them.
  private subs: Record<string, Array<(arg?: Entity) => void>> = {};
  private digits: number[] = [0, 0, 0, 0];
  private buttonPressSound: Entity;
  private resolveSound: Entity;
  private isSolved: boolean = false;
  // Seconds left until a solved padlock scrambles itself, or null when it won't.
  private scrambleIn: number | null = null;
  private name: string = 'Padlock';

  constructor(
    public src: string,
    public entity: Entity,
    public combination: number = 1234,
    public unlockedEntity: Entity,
    public unlockedAction: string = 'Open',
    public scrambleAgain: boolean = true,
    public scrambleDelay: number = 3,
  ) {
    this.name = Name.get(entity).value || this.name;

    // Create audio entities
    this.buttonPressSound = engine.addEntity();
    Transform.create(this.buttonPressSound, { parent: entity });
    AudioSource.create(this.buttonPressSound, {
      audioClipUrl: `${this.src}/sounds/Button_Press.mp3`,
      playing: false,
      loop: false,
      volume: 0.5,
    });

    this.resolveSound = engine.addEntity();
    Transform.create(this.resolveSound, { parent: entity });
    AudioSource.create(this.resolveSound, {
      audioClipUrl: `${this.src}/sounds/Resolve.mp3`,
      playing: false,
      loop: false,
      volume: 0.8,
    });
  }

  /**
   * Start function - called when the script is initialized
   */
  start() {
    console.log(`${this.name} padlock initialized for entity:`, this.entity);
    console.log('Combination:', this.combination);

    // Create 4 wheels
    const wheelPositions = [
      Vector3.create(0.195, 0.134, 0.004),
      Vector3.create(0.065, 0.134, 0.004),
      Vector3.create(-0.065, 0.134, 0.004),
      Vector3.create(-0.195, 0.134, 0.004),
    ];

    for (let i = 0; i < wheelPositions.length; i++) {
      const wheel = engine.addEntity();
      this.wheels.push(wheel);

      Transform.create(wheel, {
        parent: this.entity,
        position: wheelPositions[i],
        rotation: Quaternion.fromEulerDegrees(0, 0, 0),
      });

      GltfContainer.create(wheel, {
        src: `${this.src}/models/padlock/PadlockRullet.glb`,
        visibleMeshesCollisionMask: ColliderLayer.CL_POINTER,
        invisibleMeshesCollisionMask: ColliderLayer.CL_POINTER,
      });

      // Make wheel interactive
      const wheelIndex = i;
      pointerEventsSystem.onPointerDown(
        {
          entity: wheel,
          opts: {
            button: InputAction.IA_POINTER,
            hoverText: 'Spin',
          },
        },
        () => {
          this.spinWheel(wheelIndex);
        },
      );
    }

    // Scramble on start
    this.scramble();
  }

  /**
   * Update function - called every frame
   * @param dt - Delta time since last frame (in seconds)
   */
  update(dt: number) {
    if (this.scrambleIn === null) return;
    this.scrambleIn -= dt;
    if (this.scrambleIn <= 0) this.scramble();
  }

  /**
   * Spin a specific wheel to the next digit
   */
  private spinWheel(wheelIndex: number) {
    if (this.isSolved) return;

    // Increment digit (0-9, wraps around)
    this.digits[wheelIndex] = (this.digits[wheelIndex] + 1) % 10;

    // Rotate the wheel (36 degrees per digit, 360 total)
    const rotation = this.digits[wheelIndex] * 36;
    const wheel = this.wheels[wheelIndex];
    const transform = Transform.getMutable(wheel);
    transform.rotation = Quaternion.fromEulerDegrees(rotation, 0, 0);

    // Play button press sound
    const audioSource = AudioSource.getMutable(this.buttonPressSound);
    audioSource.playing = false; // Reset
    audioSource.playing = true;

    // Check if solved
    this.checkCombination();
  }

  private isCombination(): boolean {
    return parseInt(this.digits.join('')) === this.combination;
  }

  /**
   * Check if the current combination matches the target
   */
  private checkCombination() {
    if (this.isCombination() && !this.isSolved) {
      this.onSolve();
      if (this.unlockedEntity) {
        getActionEvents(this.unlockedEntity).emit(this.unlockedAction, {});
      }
    }
  }

  /**
   * Called when the padlock is solved
   */
  private onSolve() {
    this.isSolved = true;
    this.scrambleIn = this.scrambleAgain ? this.scrambleDelay : null;
    console.log(`${this.name} padlock solved!`);

    // playSound starts the sound over, so it's heard every time the padlock is solved
    AudioSource.playSound(this.resolveSound, `${this.src}/sounds/Resolve.mp3`);

    for (const fn of this.subs.unlock ?? []) fn();
  }

  /** Subscribe a reaction to this item's events (currently 'unlock'). */
  onEvent(name: string, fn: (arg?: Entity) => void) {
    (this.subs[name] ??= []).push(fn);
  }

  /**
   * Scramble the wheels to random positions, so the padlock can be solved (again)
   */
  public scramble() {
    this.isSolved = false;
    this.scrambleIn = null;

    do {
      this.digits = this.digits.map(() => Math.floor(Math.random() * 10));
    } while (this.isCombination());

    for (let i = 0; i < 4; i++) {
      // Update wheel rotation
      const rotation = this.digits[i] * 36;
      const wheel = this.wheels[i];
      const transform = Transform.getMutable(wheel);
      transform.rotation = Quaternion.fromEulerDegrees(rotation, 0, 0);
    }

    console.log(`${this.name} padlock scrambled to:`, this.digits.join(''));
  }
}
