import {compareUnityPlayer} from './compare-emm-player.mjs'
for(const input of process.argv.slice(2).filter(v=>!['--require-worker','--native-rig'].includes(v)))
  await compareUnityPlayer(input,'ponton',process.argv.includes('--require-worker'))
