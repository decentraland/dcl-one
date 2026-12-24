// The reference client's movement effects as numbers (locomotion-vfx-reference.test.ts). Units: m, s and radians. A
// curve's times are shares of a lump's life.

export type Range = [number, number]
// before, after: the slopes either side of the key
export type Key = [time: number, value: number, before: number, after: number]

const LUMP = {
  lifetime: [0.1, 0.3] as Range, // drawn for each lump
  size: [0, 0.1] as Range, // drawn for each lump: the mesh's scale before its curve
  speed: 2, // times its curve
  smoothness: 1,
  metallic: 0,
  // linear RGB, multiplied over the life from the first to the second
  colour: [[1, 1, 1], [0.4292452931404114, 0.8341065049171448, 1]],
}

export const REFERENCE = {
  // the puff of a step on every gait, a jump and a landing
  dust: {
    code: {
      ...LUMP,
      count: 5,
      interval: 0.25,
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
