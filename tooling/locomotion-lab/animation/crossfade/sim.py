"""Frame-by-frame weights of the stock and the new AnimationTransitions models, 60 fps."""

DT = 1 / 60


class Old:
    def __init__(s, first):
        s.main, s.tr, s.w = first, [], {first: 1.0}

    def play(s, new, d):
        if s.main != new:
            s.tr.append([s.w.get(s.main, 0.0), 1 / d, s.main])
        s.main = new
        s.tr = [t for t in s.tr if t[2] != new]
        s.w.setdefault(new, 1.0)

    def step(s, dt):
        rem = 1.0
        for t in reversed(s.tr):
            t[0] = max(0.0, t[0] - t[1] * dt)
            s.w[t[2]] = t[0] * rem
            rem -= s.w[t[2]]
        s.w[s.main] = rem
        for t in [t for t in s.tr if t[0] <= 0]:
            s.w.pop(t[2], None)
        s.tr = [t for t in s.tr if t[0] > 0]


class New:
    def __init__(s, first):
        s.l = [[1.0, 0.0, first]]
        s.w = {first: 1.0}

    def weights(s):
        rem, out = 1.0, {}
        for i in range(len(s.l) - 1, -1, -1):
            w = rem if i == 0 else s.l[i][0] * rem
            rem -= w
            out[s.l[i][2]] = w
        return out

    def play(s, new, d):
        if s.l[-1][2] == new:
            return
        idx = next((i for i, l in enumerate(s.l) if l[2] == new), None)
        if idx is None:
            share = 0.0
        else:
            w = s.weights()
            share = w.pop(new)
            del s.l[idx]
            rem = 1 - share
            for l in reversed(s.l):
                l[0] = min(1.0, w[l[2]] / rem) if rem > 0 else 1.0
                rem -= w[l[2]]
        s.l.append([share, 1 / d, new])

    def step(s, dt):
        for l in s.l:
            l[0] = min(1.0, l[0] + l[1] * dt)
        s.w = s.weights()
        fulls = [i for i, l in enumerate(s.l) if l[0] >= 1.0]
        if fulls:
            for l in s.l[: fulls[-1]]:
                s.w.pop(l[2], None)
            s.l = s.l[fulls[-1]:]


def run(model, script):
    m = model("A")
    rows, frame = [], 0
    for kind, *a in script:
        if kind == "play":
            m.play(*a)
        else:
            for _ in range(a[0]):
                m.step(DT)
                frame += 1
                rows.append((frame, {k: round(v, 3) for k, v in sorted(m.w.items()) if v > 1e-6}))
    return rows


SCENARIOS = {
    "single A->B 0.4 s": [("play", "B", 0.4), ("step", 6)],
    "single A->B 0.131 s": [("play", "B", 0.131), ("step", 9)],
    "single A->B 0.1 s": [("play", "B", 0.1), ("step", 6)],
    "A->B 0.4 s, C 0.1 s after 6 frames (B 25 %)": [("play", "B", 0.4), ("step", 6), ("play", "C", 0.1), ("step", 7)],
    "A->B 0.4 s, C 0.1 s after 12 frames (B 50 %)": [("play", "B", 0.4), ("step", 12), ("play", "C", 0.1), ("step", 7)],
    "A->B 0.131 s, C 0.1 s after 4 frames (B 51 %)": [("play", "B", 0.131), ("step", 4), ("play", "C", 0.1), ("step", 7)],
    "A->B 0.4 s, back to A 0.4 s after 12 frames": [("play", "B", 0.4), ("step", 12), ("play", "A", 0.4), ("step", 3)],
}

for name, script in SCENARIOS.items():
    print(f"## {name}")
    for label, model in (("before", Old), ("after", New)):
        rows = run(model, script)
        print(f"- {label}: " + "; ".join(f"f{f} " + " ".join(f"{k}={v}" for k, v in w.items()) for f, w in rows))
    print()
