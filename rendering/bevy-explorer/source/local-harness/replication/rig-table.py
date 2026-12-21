# /// script
# requires-python = ">=3.10"
# dependencies = []
# ///
"""The replication rig's summary table, from the `cell` lines its tests print.

  cargo test -p avatar --lib replication_sim -- --nocapture --test-threads=1 > after.txt
  uv run rig-table.py after.txt [--before before.txt]
  uv run rig-table.py after.txt --edges [--cells jog_clean,turn_clean]

Each `cell <name> | ...` line is one cell, the worst of its three runs (60, 30 and 144 fps). Over
the cells both logs have (or every cell of one log), it prints:

  latency past the network   median over the cells, ms
  jerks                      sum
  jump apex error            sum of `peak`, cm (a cell without a jump adds nothing)
  glide_n2, jog_n4           position P95 of those two cells, cm

Positions and jerks are taken at the cell's one best shift (`pos p95 at the latency`, `jerks N (M
at the latency)`; a rig that prints no such field reports `pos p50/p95/max` and `jerks N` at that
shift), so two receivers compare on the same measure.
`peak` is what the rig prints: at its best shift before the rig measured peaks at the observer's
playhead, at the playhead since. The `<name>_shared` cells are left out of this table.

--edges sets the shipped edges beside the shared ones: each cell `<name>` against its twin
`<name>_shared`, run through the receive path drawing its pairs with `/remote_playback edges
shared`. It prints the perception measures (M1 to M13, replication_sim/perception.rs) with their
bars: first over the cells (their median, a sum for counts, the largest for maxima, the least for
minima; a bar that holds up to a network level, over the cells at that level or below) for each
edges, then a table for each pair of cells. A value past its bar, at a network level the bar holds
at, is marked ✗. M5 holds each column to its own edges' bars, as the rig does: the shipped edges'
pairs not one cubic and their steps, the shared edges' pairs they clamp (they draw no step).
"""
import argparse
import re
import statistics
import sys

PAST = re.compile(r"\((?P<v>[-\d.]+|-) ?(?:ms )?past the network\)")
POS = re.compile(r"pos p50/p95/max [-\d.NaN]+/(?P<v>[-\d.NaN]+)/[-\d.NaN]+ cm")
POS_AT_L = re.compile(r"pos p95 at the latency (?P<v>[-\d.NaN]+) cm")
PEAK = re.compile(r"peak (?P<v>[-\d.NaN]+) cm")
JERKS = re.compile(r"jerks (?P<v>\d+)")
JERKS_AT_L = re.compile(r"jerks \d+ \((?P<v>\d+) at the latency\)")
EDGES = re.compile(r" \| edges (?P<v>[\w-]+) \| ")
PERCEPTION = re.compile(r"perception \[(?P<body>[^\]]*)\]")
NET_LEVEL = re.compile(r"^N(?P<v>\d+)\b")
# With --test-threads=1, libtest prints `test <name> ... ` and the test's first output on one line.
LIBTEST = re.compile(r"^test \S+ \.\.\. (?=cell )")
CELLS = ("glide_n2", "jog_n4")
SHARED = "_shared"


def number(m):
    try:
        v = float(m["v"]) if m else float("nan")
    except ValueError:
        return float("nan")
    return v


def perception(report):
    """The `perception [key=value ...]` measures of a cell's report, `-` read as not a number."""
    m = PERCEPTION.search(report)
    if not m:
        return {}
    out = {}
    for pair in m["body"].split():
        key, _, value = pair.partition("=")
        try:
            out[key] = float(value)
        except ValueError:
            out[key] = float("nan")
    return out


def parse(path):
    out = {}
    with open(path, encoding="utf-8", errors="replace") as f:
        for line in f:
            line = LIBTEST.sub("", line, count=1)
            if not line.startswith("cell "):
                continue
            fields = line[5:].split(" | ")
            name = fields[0].strip()
            report = line.rsplit(" | ", 1)[-1]
            pos = POS_AT_L.search(report) or POS.search(report)
            level = NET_LEVEL.match(fields[2]) if len(fields) > 2 else None
            edges = EDGES.search(line)
            out[name] = {"past": number(PAST.search(report)), "pos": number(pos),
                         "peak": number(PEAK.search(report)),
                         "jerks": number(JERKS_AT_L.search(report) or JERKS.search(report)),
                         "edges": edges["v"] if edges else None,
                         "level": int(level["v"]) if level else None,
                         "perception": perception(report)}
    if not out:
        raise SystemExit(f"{path}: no `cell` lines (run the tests with --nocapture)")
    return out


def finite(xs):
    return [x for x in xs if x == x]


def summary(cells, names):
    rows = {
        "Latency past the network, median per cell, ms": statistics.median(finite(cells[n]["past"] for n in names)),
        "Jerks, sum": sum(finite(cells[n]["jerks"] for n in names)),
        "Jump apex error, sum, cm": sum(finite(cells[n]["peak"] for n in names)),
    }
    for c in CELLS:
        rows[f"{c}: position P95, cm"] = cells[c]["pos"] if c in cells else float("nan")
    return rows


def _le(bar):
    return lambda v: v <= bar


def _ge(bar):
    return lambda v: v >= bar


# The perception rows --edges prints: key (the rig's), label, decimals,
# how the cells' values join (`med`ian, `max`, `sum`), the bar as printed, the test a value passes
# (None: no bar) and the highest network level the bar holds at (None: every level). The bars are
# the ones the rig's cells hold (`HELD` in replication_sim/cells.rs).
ROWS = (
    ("m1_smooth_p95", "M1 Δv smooth P95, m/s", 2, "med", "", None, None),
    ("m1_smooth_p99", "M1 Δv smooth P99, m/s", 2, "med", "≤ 0.4", _le(0.4), None),
    ("m1_smooth_max", "M1 Δv smooth max, m/s", 2, "max", "", None, None),
    ("m1_smooth_share", "M1 Δv smooth > 0.13 m/s, %", 1, "med", "", None, None),
    ("m1_events_p99", "M1 Δv events P99, m/s", 2, "med", "≤ 0.4", _le(0.4), None),
    ("m1_events_share", "M1 Δv events > 0.13 m/s, %", 1, "med", "", None, None),
    ("m1_start_p99", "M1 Δv start P99, m/s", 2, "med", "≤ 0.4", _le(0.4), None),
    ("m1_start_share", "M1 Δv start > 0.13 m/s, %", 1, "med", "", None, None),
    ("m1_event_take_off_p99", "M1 Δv take-off P99, m/s", 2, "med", "", None, None),
    ("m1_event_landing_p99", "M1 Δv landing P99, m/s", 2, "med", "", None, None),
    ("m1_event_start_p99", "M1 Δv start of motion P99, m/s", 2, "med", "", None, None),
    ("m1_event_stop_p99", "M1 Δv stop P99, m/s", 2, "med", "", None, None),
    ("m1_event_turn_p99", "M1 Δv turn P99, m/s", 2, "med", "", None, None),
    ("m1_event_impulse_p99", "M1 Δv impulse P99, m/s", 2, "med", "", None, None),
    ("m1_event_platform_p99", "M1 Δv moving ground P99, m/s", 2, "med", "", None, None),
    ("m1_event_gap_p99", "M1 Δv packet gap P99, m/s", 2, "med", "", None, None),
    ("m2_strict_per_s", "M2 Δv > 0.13 m/s episodes per smooth s", 2, "med", "< 0.5", _le(0.5), None),
    ("m2_seen_per_s", "M2 Δv > 0.4 m/s episodes per smooth s", 2, "med", "0", _le(0.0), None),
    ("m3_mod_p50", "M3 speed modulation P50 of 1 s windows, %", 1, "med", "≤ 12 (strict ≤ 5)", _le(12), None),
    ("m3_mod_max", "M3 speed modulation max of 1 s windows, %", 1, "max", "≤ 12 (strict ≤ 5)", _le(12), None),
    ("m3_pulse_share", "M3 speed power at 10 Hz and harmonics, %", 1, "med", "", None, None),
    ("m4_rms", "M4 perceived Δv (τ 40 ms) RMS, m/s", 3, "med", "comparative", None, None),
    ("m4_max", "M4 perceived Δv (τ 40 ms) max, m/s", 2, "max", "≤ 0.4", _le(0.4), None),
    ("m5_smooth_pairs", "M5 pairs on smooth motion", 0, "sum", "", None, None),
    ("m5_rejected_pct", "M5 pairs on smooth motion not one cubic, %", 1, "med", "< 5 (two-piece)", _le(5), None),
    ("m5_line_pct", "M5 pairs on smooth motion drawn straight, %", 1, "med", "", None, None),
    ("m5_step_p95", "M5 step of stepped pairs on smooth motion P95, m/s", 2, "med", "≤ 0.13 (two-piece)", _le(0.13), None),
    ("m5_left_p95", "M5 |left|/Δs of stepped pairs P95, m/s", 2, "med", "", None, None),
    ("m5_shared_break_pct", "M5 pairs on smooth motion the shared edges clamp, %", 1, "med", "< 5 (shared)", _le(5), None),
    ("m5_jitter_corr", "M5 correlation of not one cubic with |Δs − 100 ms|", 2, "med", "", None, None),
    ("m6_over_cm", "M6 stop overshoot max, cm", 1, "max", "≤ 5", _le(5), None),
    ("m6_return_cm", "M6 stop return max, cm", 1, "max", "≤ 5 (target 2)", _le(5), None),
    ("m6_v_back", "M6 stop v_back max, m/s", 2, "max", "≤ 0.4", _le(0.4), None),
    ("m6_settle_ms", "M6 stop settle max, ms", 0, "max", "", None, None),
    ("m6_unsettled", "M6 stops never settled within a second", 0, "sum", "", None, None),
    ("m7_lag_frames", "M7 take-off lag max size, frames", 2, "max", "≤ 1", _le(1), None),
    ("m7_dip_cm", "M7 dip at take-off max, cm", 1, "max", "≤ 1", _le(1), None),
    ("m7_g_min", "M7 g_eff ratio min", 2, "min", "≥ 0.92", _ge(0.92), None),
    ("m7_g_max", "M7 g_eff ratio max", 2, "max", "≤ 1.30", _le(1.30), None),
    ("m8_backward", "M8 backward", 0, "sum", "0 (N0–N2)", _le(0), 2),
    ("m8_freeze", "M8 freeze ≥ 100 ms", 0, "sum", "0 (N0–N2)", _le(0), 2),
    ("m8_ghost_move", "M8 ghost_move", 0, "sum", "0 (N0–N2)", _le(0), 2),
    ("m8_rest_drift_cm", "M8 rest_drift max, cm", 2, "max", "≤ 0.5 (N0–N2)", _le(0.5), 2),
    ("m9_heading_pct", "M9 heading > 45°, % of moving frames", 2, "med", "0 (N0–N1)", _le(0), 1),
    ("m9_turn_over", "M9 turn_over yaw max, deg", 1, "max", "≤ 5", _le(5), None),
    ("m9_turn_lag_ms", "M9 turn lag max size, ms", 0, "max", "≤ 30", _le(30), None),
    ("m9_e_perp_p95", "M9 E⊥ on path turns P95, cm", 1, "med", "not tightened", None, None),
    ("m10_rate_step", "M10 rate change per frame max", 3, "max", "", None, None),
    ("m10_c3_p1", "M10 C3 playhead rate over 1 s, P1", 3, "min", "≥ 0.90", _ge(0.90), None),
    ("m10_c3_p99", "M10 C3 playhead rate over 1 s, P99", 3, "max", "≤ 1.06", _le(1.06), None),
    ("m11_lat_obs_p95", "M11 sideways speed P95, replica, m/s", 2, "med", "comparative", None, None),
    ("m12_ldlj_src", "M12 LDLJ smooth, source", 2, "med", "comparative", None, None),
    ("m12_ldlj_obs", "M12 LDLJ smooth, replica", 2, "med", "comparative", None, None),
    ("m12_sparc_obs", "M12 SPARC smooth, replica", 3, "med", "comparative", None, None),
    ("m13_h_p95", "M13 E_play horizontal P95, cm", 1, "med", "≤ 10 (N0–N1)", _le(10), 1),
    ("m13_v_p95", "M13 E_play vertical P95, cm", 1, "med", "≤ 10 (N0–N1)", _le(10), 1),
    ("m13_start_h_p95", "M13 E_play horizontal start P95, cm", 1, "med", "", None, None),
)

# The rows whose bar holds only for a column of these edges, as the rig's cells hold M5: the
# shipped edges on the pairs not one cubic and their steps, the shared ones on the pairs they clamp.
EDGES_BAR = {"m5_rejected_pct": "two-piece", "m5_step_p95": "two-piece", "m5_shared_break_pct": "shared"}


def joined(cells, key, agg, scope=None):
    """The values of `key` of the cells at network level `scope` or below (every cell for None, and
    a cell of no level), joined as `agg` says; not a number when none has one."""
    xs = finite(c["perception"].get(key, float("nan")) for c in cells
                if scope is None or c["level"] is None or c["level"] <= scope)
    if not xs:
        return float("nan")
    joins = {"max": max, "min": min, "sum": sum}
    return joins.get(agg, statistics.median)(xs)


def edges_pairs(cells, only=None):
    """(name, shipped, shared) for each cell with a `<name>_shared` twin, `only` those named."""
    return [(name, cells[name], cells[name + SHARED]) for name in sorted(cells)
            if name + SHARED in cells and (only is None or name in only)]


def perception_table(columns, level=None):
    """A row a perception measure with its bar, a column a (label, values, edges) triple: `edges`
    the edges its cells drew their pairs with (None: unknown, every bar holds). `level` is the
    network level of the cells (None: unknown, every bar holds)."""
    def fmt(v, d):
        return "-" if v != v else f"{v:.{d}f}"
    out = ["| Metric | Bar | " + " | ".join(label for label, _, _ in columns) + " |",
           "|" + "---|" * (2 + len(columns))]
    for key, label, dec, _, bar, test, scope in ROWS:
        cells = []
        for _, values, edges in columns:
            v = values.get(key, float("nan"))
            holds = (scope is None or level is None or level <= scope) and (
                edges is None or EDGES_BAR.get(key, edges) == edges)
            past = test is not None and holds and v == v and not test(v)
            cells.append(fmt(v, dec) + (" ✗" if past else ""))
        out.append(f"| {label} | {bar} | " + " | ".join(cells) + " |")
    return "\n".join(out)


def edges_report(cells, only=None):
    """The --edges tables: the cells' joined values for each edges, then each pair of cells."""
    pairs = edges_pairs(cells, only)
    missing = sorted(set(only or ()) - {name for name, _, _ in pairs})
    if missing:
        raise SystemExit(f"no cell with a `<name>_shared` twin is named {', '.join(missing)}")
    if not pairs:
        raise SystemExit("no cell has a `<name>_shared` twin")
    shipped_edges, shared_edges = pairs[0][1]["edges"], pairs[0][2]["edges"]
    shipped, shared = shipped_edges or "shipped", shared_edges or "shared"
    joined_side = {
        label: {key: joined([p[side] for p in pairs], key, agg, scope) for key, _, _, agg, _, _, scope in ROWS}
        for side, label in ((2, shared), (1, shipped))}
    lines = [f"{len(pairs)} cells ({', '.join(p[0] for p in pairs)}), each the worst of its 3 runs; "
             "over the cells: median, sum for counts, the largest for maxima", "",
             perception_table([(shared, joined_side[shared], shared_edges),
                               (shipped, joined_side[shipped], shipped_edges)])]
    for name, mine, twin in pairs:
        lines += ["", f"{name}", "",
                  perception_table([(shared, twin["perception"], twin["edges"]),
                                    (shipped, mine["perception"], mine["edges"])],
                                   mine["level"])]
    return "\n".join(lines)


def main():
    sys.stdout.reconfigure(encoding="utf-8")
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("after", help="the cargo test output of the build measured")
    ap.add_argument("--before", help="the cargo test output to compare with")
    ap.add_argument("--edges", action="store_true",
                    help="the perception measures, each cell against its `<name>_shared` twin")
    ap.add_argument("--cells", help="with --edges, only these cells, comma-separated")
    a = ap.parse_args()
    if a.edges and a.before:
        ap.error("--edges compares the edges of one log: leave out --before")
    if a.cells and not a.edges:
        ap.error("--cells chooses the cells of --edges: give --edges too")
    after = parse(a.after)
    if a.edges:
        print(edges_report(after, set(a.cells.split(",")) if a.cells else None))
        return
    before = parse(a.before) if a.before else None
    names = sorted(set(after) & set(before)) if before else sorted(after)
    names = [n for n in names if not n.endswith(SHARED)]
    if not names:
        raise SystemExit("no cell to summarise: the `<name>_shared` twins are left out of the summary")
    fmt = lambda v: "-" if v != v else f"{v:.1f}".removesuffix(".0")
    moving = sum(1 for n in names if after[n]["past"] == after[n]["past"])
    print(f"| {len(names)} cells ({moving} with movement), worst of 3 runs | " + ("Before | After |" if before else "Value |"))
    print("|---|---|" + ("---|" if before else ""))
    rows_after = summary(after, names)
    rows_before = summary(before, names) if before else None
    for label, v in rows_after.items():
        print(f"| {label} | " + (f"{fmt(rows_before[label])} | " if before else "") + f"{fmt(v)} |")


if __name__ == "__main__":
    main()
