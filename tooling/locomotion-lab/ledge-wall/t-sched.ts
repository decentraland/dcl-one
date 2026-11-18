import { traceProfile } from '../harness/candidates/scratch-tools/tracefit.ts';
const bt = traceProfile(process.argv[2]);
const r0 = bt.reply[0];
bt.setFit(-1, bt.prof.dt[0], 0);
const { d, r, sdt } = bt.prof.ticks!;
console.log('d', d.slice(0, 20).join(','));
console.log('r', r.slice(0, 20).join(','));
console.log('sdt', sdt.slice(0, 8).map((x: number) => x?.toFixed(4)).join(','), 'dt', bt.prof.dt.slice(0, 8).map((x: number) => x.toFixed(4)).join(','));
