// Writes the textures of tools/textures.ts to assets/textures, the dust's baked from tools/dust-lump.fbx:
// `node tools/write-textures.ts`.
import { readFileSync, writeFileSync } from 'node:fs'
import { readMesh } from './fbx.ts'
import { encodePng, textures } from './textures.ts'

const mesh = readMesh(readFileSync(new URL('./dust-lump.fbx', import.meta.url)))
for (const [name, image] of Object.entries(textures(mesh))) {
  writeFileSync(new URL(`../assets/textures/${name}`, import.meta.url), encodePng(image()))
}
