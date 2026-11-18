import * as path from 'node:path';
import { bundleScene } from '../harness/lib/scene.ts';
const code = await bundleScene(path.resolve(process.argv[2]));
console.log(code.match(/function initParamters\([^)]*\)\s*\{/g));
