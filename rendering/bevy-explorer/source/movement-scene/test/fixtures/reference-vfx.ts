// The reference client's movement effects as numbers, to check this scene's against (locomotion-vfx-reference.test.ts).
// `code` holds each effect's settings, as opposed to what its frames show. Units: metres, seconds, radians; a curve's
// times are shares of a lump's life. How the effects look next to the avatar, their light and their colour on screen show
// only in the running client.

export type Range = [number, number]
// a curve's key: its time, its value, and its slope before and after it
export type Key = [time: number, value: number, before: number, after: number]

const LUMP = {
  lifetime: [0.1, 0.3] as Range, // drawn for each lump
  size: [0, 0.1] as Range, // drawn for each lump: the mesh's scale before its curve
  speed: 2, // times its curve
  // how the lump is lit: opaque, by the scene's lights, with no shadow of its own
  smoothness: 1,
  metallic: 0,
  // linear RGB, multiplied over the life from the first to the second
  colour: [[1, 1, 1], [0.4292452931404114, 0.8341065049171448, 1]],
}

export const REFERENCE = {
  // the one effect of a step on every gait, of a jump and of a landing
  dust: {
    code: {
      ...LUMP,
      count: 5,
      interval: 0.25, // the least time between two jumps' puffs, and between two landings'
      // thrown from anywhere in a ball, along the line from its centre, over an arc about the vertical
      radius: 0.10989166051149368,
      arc: 2,
      sizeCurve: [
        [0, 0, 6.615680694580078, 6.615680694580078],
        [0.13168105483055116, 0.9964942932128906, 0.04986687749624252, 0.04986687749624252],
        [1, 0, -1.147613286972046, -1.147613286972046],
      ] as Key[],
      speedCurve: [
        [0, 1.4989593029022217, 0, 0], [0.49383544921875, 1.9860656261444092, 0, 0], [0.800000011920929, 0, 0, 0],
      ] as Key[],
    },
  },
  airJumpRing: {
    code: {
      ...LUMP,
      count: 20,
      radius: 0.20000000298023225, // of the level circle they are thrown out from
      sizeCurve: [
        [0, 0, 6.615680694580078, 6.615680694580078],
        [0.11666641384363175, 1.4821434020996094, 0.04986687749624252, 0.04986687749624252],
        [1, 0, -1.6778978109359742, -1.6778978109359742],
      ] as Key[],
      speedCurve: [
        [0, 1.4989593029022217, 0, 0], [0.5, 1.4989593029022217, 0, 0], [0.800000011920929, 0, 0, 0],
      ] as Key[],
    },
  },
} as const
