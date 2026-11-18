// Busy worker standing in for Bevy's compute/render workers keeping cores busy. Stopped by terminate().
let x = 0;
for (;;) { for (let i = 0; i < 100000; i++) x += Math.sqrt(i); if (x < 0) postMessage(x); }
