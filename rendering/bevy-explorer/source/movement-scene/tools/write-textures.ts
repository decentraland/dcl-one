// Writes the textures of tools/textures.ts to assets/textures: `node tools/write-textures.ts`.
import { writeFileSync } from 'node:fs'
import { encodePng, TEXTURES } from './textures.ts'

for (const [name, image] of Object.entries(TEXTURES)) {
  writeFileSync(new URL(`../assets/textures/${name}`, import.meta.url), encodePng(image()))
}
