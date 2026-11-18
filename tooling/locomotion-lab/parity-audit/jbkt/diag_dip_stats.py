# Summary of diag_dip events in Bevy free-play traces: clean switches (steady speed >= 7.5 m/s before, keys held
# >= 0.25 s after) between a diagonal and a cardinal key combo, same gait, grounded. Usage: python -I diag_dip_stats.py <trace>...
import subprocess, sys, re, statistics
dips = []
for f in sys.argv[1:]:
    out = subprocess.run([sys.executable, '-I', __file__.replace('_stats', ''), f], capture_output=True, text=True).stdout
    for m in re.finditer(r'v0=\s*([\d.]+) min=\s*([\d.]+) \(\s*([-\d.]+)% dip at \+([\d.]+)s\) next change \+([\d.]+)s', out):
        v0, vmin, dip, tmin, nxt = map(float, m.groups())
        if v0 >= 7.5 and nxt >= 0.25: dips.append(dip)
dips.sort()
print(f'clean diagonal<->cardinal switches: {len(dips)}; dip median {statistics.median(dips):.0f}%, p25 {dips[len(dips)//4]:.0f}%, p75 {dips[3*len(dips)//4]:.0f}%, >=15%: {sum(d>=15 for d in dips)}')
