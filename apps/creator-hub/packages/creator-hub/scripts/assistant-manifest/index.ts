import fs from 'fs';

import { buildAssistantManifest } from '../../main/src/modules/ai-sharing/manifest';

const [out, appVersion, dclOneCommit] = process.argv.slice(2).filter(arg => arg !== '--');
if (!out || !appVersion || !/^[0-9a-f]{40}$/.test(dclOneCommit ?? '')) {
  console.error('usage: assistant-manifest.ts <out.json> <app version> <dcl-one commit sha>');
  process.exit(2);
}

const manifest = await buildAssistantManifest({ appVersion, dclOneCommit });
fs.writeFileSync(out, `${JSON.stringify(manifest, null, 2)}\n`);
console.log(
  `assistant-manifest: ${manifest.tools.length} tools, prompt ${manifest.systemPromptHash.slice(0, 12)}, tools ${manifest.toolsHash.slice(0, 12)}`,
);
process.exit(0);
