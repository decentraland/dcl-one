"""Hand-apply the LocomotionState additions to the SDK API report (playground-assets.api.md)."""
import sys

path = sys.argv[1]
s = open(path, encoding='utf-8', newline='').read()
NL = '\r\n'


def block(text):
    return text.replace('\n', NL)


def rep(old, new):
    global s
    old, new = block(old), block(new)
    assert s.count(old) == 1, old[:120]
    s = s.replace(old, new)


rep('''export function getWorldRotation(engine: WorldTransformEngine, entity: Entity): QuaternionType;

''', '''export function getWorldRotation(engine: WorldTransformEngine, entity: Entity): QuaternionType;

// @public (undocumented)
export const enum GlideState {
    GS_CLOSED = 0,
    GS_CLOSING = 3,
    GS_GLIDING = 2,
    GS_OPENING = 1
}

''')

rep('''export type LocalDirectionRaycastSystemOptions = {
    direction?: PBVector3;
};

''', '''export type LocalDirectionRaycastSystemOptions = {
    direction?: PBVector3;
};

// @public (undocumented)
export const enum LocomotionGait {
    // (undocumented)
    LG_IDLE = 0,
    // (undocumented)
    LG_JOG = 2,
    // (undocumented)
    LG_RUN = 3,
    // (undocumented)
    LG_WALK = 1
}

// @public (undocumented)
export interface LocomotionState {
    // (undocumented)
    gait: LocomotionGait;
    // (undocumented)
    glideState: GlideState;
    grounded: boolean;
    jumpCount: number;
    sliding: boolean;
    stunned: boolean;
}

// @public (undocumented)
export namespace LocomotionState {
    // (undocumented)
    export function decode(input: _m0.Reader | Uint8Array, length?: number): LocomotionState;
    // (undocumented)
    export function encode(message: LocomotionState, writer?: _m0.Writer): _m0.Writer;
}

''')

rep('''    groundDirection?: PBVector3 | undefined;
    orientation: number;
    tiltPitch?: number | undefined;''', '''    groundDirection?: PBVector3 | undefined;
    locomotion?: LocomotionState | undefined;
    orientation: number;
    tiltPitch?: number | undefined;''')

open(path, 'w', encoding='utf-8', newline='').write(s)
