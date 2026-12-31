"""Read the jump tape of one build, or compare two: is a short press lost between two controller reads?"""

from statistics import median

from web_pair import EXIT, setup_issues

# Released and pressed again within one frame: the order of the two edges is a separate defect.
REPORTED_ONLY = "air-notch"
# The base build is expected to lose these. Everything else has to work in both builds.
LOST_BEFORE = ("tap", "air-tap")


def cells_of(runs):
    table = {}
    for run in runs:
        for row in run["report"]["metrics"]["jump"]:
            cell = table.setdefault((row["kind"], row["fps"]), {}).setdefault(run["arm"], {
                "attempts": 0, "valid": 0, "jumped": 0, "lost": 0, "extra": 0, "excluded": {}, "unread": 0, "apexM": []})
            cell["attempts"] += 1
            if row["validity"] == "valid":
                cell["valid"] += 1
                cell[row["outcome"]] += 1
                cell["apexM"].append(row["apexM"])
            else:
                reason = f"{row['validity']}:{row['outcome']}"
                cell["excluded"][reason] = cell["excluded"].get(reason, 0) + 1
                # Whether or not the edges shared a read, the fixed build owes a jump for a press on the ground.
                cell["unread"] += row["kind"] in ("tap", "short", "hold") and row["outcome"] != "jumped"
    for cells in table.values():
        for cell in cells.values():
            cell["apexM"] = median(cell["apexM"]) if cell["apexM"] else None
    return table


def compare_jump(web):
    runs = web["runs"]
    if any(run["report"]["status"] == "error" for run in runs):
        web["comparison"] = {"status": "error", "reason": "See per-run errors"}
        return EXIT["error"]
    table = cells_of(runs)
    tested = "fixed" if "fixed" in web["builds"] else "base"
    issues = setup_issues(web)
    failures = []
    for (kind, fps), cells in table.items():
        if kind == REPORTED_ONLY:
            continue
        name = f"{kind} at {fps} FPS"
        for arm, cell in cells.items():
            if cell["valid"] < min(cell["attempts"], max(3, cell["attempts"] / 3)):
                issues.append(f"{name}, {arm}: only {cell['valid']} of {cell['attempts']} attempts were valid")
            wrong = cell["lost"] + cell["extra"]
            if arm == tested and wrong:
                failures.append(f"{name}, {arm}: {cell['lost']} presses lost, {cell['extra']} attempts with an extra jump")
            elif arm != tested and cell["extra"]:
                issues.append(f"{name}, {arm}: {cell['extra']} attempts with an extra jump")
            elif arm != tested and cell["lost"] and kind not in LOST_BEFORE:
                issues.append(f"{name}, {arm}: {cell['lost']} presses lost in a case that should work in both builds")
            if arm == tested and cell["unread"]:
                issues.append(f"{name}, {arm}: the jump count was also wrong in {cell['unread']} excluded attempts")
        if len(cells) == 2 and kind in LOST_BEFORE and cells["base"]["valid"] and not cells["base"]["lost"]:
            issues.append(f"{name}: the base build never lost the press, so there is nothing to compare")
        heights = [cell["apexM"] for cell in cells.values()]
        if len(cells) == 2 and kind in ("short", "hold") and None not in heights and abs(heights[1] / heights[0] - 1) > 0.15:
            issues.append(f"{name}: the jump height differs between the builds, {heights[0]:.2f} and {heights[1]:.2f} m")
        held = table.get(("hold", fps), {}).get(tested, {}).get("apexM")
        if kind == "tap" and held and cells[tested]["jumped"] and cells[tested]["apexM"] > 0.75 * held:
            issues.append(f"{name}, {tested}: a released tap rose as high as a held jump")

    print(f"\n{'case':22}{'build':7}{'valid':>8}{'jumped':>8}{'lost':>6}{'extra':>7}{'apex m':>8}  excluded")
    for (kind, fps), cells in table.items():
        for arm, cell in cells.items():
            apex = "-" if cell["apexM"] is None else f"{cell['apexM']:.2f}"
            note = " (reported only)" if kind == REPORTED_ONLY else ""
            print(f"{f'{kind} {fps}fps':22}{arm:7}{cell['valid']:>4}/{cell['attempts']:<3}{cell['jumped']:>8}{cell['lost']:>6}"
                  f"{cell['extra']:>7}{apex:>8}  {cell['excluded'] or ''}{note}")
    frames = {f"{run['arm']}-{run['round']}": run["report"]["metrics"]["frames"] for run in runs}
    for run, by_fps in frames.items():
        print(f"{run} frame intervals (ms):", {fps: {key: round(value, 1) for key, value in row.items()}
                                              for fps, row in by_fps.items()})
    for label, lines in (("Failure", failures), ("Issue", issues)):
        for line in lines:
            print(f"{label}: {line}")
    status = "fail" if failures else "inconclusive" if issues else "pass"
    web["comparison"] = {"status": status, "failures": failures, "issues": issues, "frameIntervalMs": frames,
                         "table": {f"{kind}-{fps}fps": cells for (kind, fps), cells in table.items()}}
    print("Result:", status)
    return EXIT[status]
