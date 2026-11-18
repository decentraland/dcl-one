"""Read a text-serialized AnimationClip (.anim YAML) and evaluate its transform curves.

Only generic transform curves are supported (m_RotationCurves quaternions, m_PositionCurves,
m_ScaleCurves). Euler, compressed, float (muscle) and PPtr curves must be empty; the parser
refuses the clip otherwise. Weighted tangents are refused too.

Evaluation follows the reference runtime: per-component cubic Hermite between keys using the
stored slopes; an infinite outSlope (left key) or inSlope (right key) holds the left value
(constant segment); before the first / after the last key the end value is held; quaternion
components are evaluated independently and the result normalized.
"""
import math
import re

import numpy as np
import yaml

try:
    Loader = yaml.CSafeLoader
except AttributeError:  # pragma: no cover
    Loader = yaml.SafeLoader

_SECTIONS = ("m_RotationCurves", "m_CompressedRotationCurves", "m_EulerCurves", "m_PositionCurves",
             "m_ScaleCurves", "m_FloatCurves", "m_PPtrCurves")


def _num(v):
    if isinstance(v, (int, float)):
        return float(v)
    s = str(v).strip()
    if s in ("Infinity", "+Infinity", "inf"):
        return math.inf
    if s in ("-Infinity", "-inf"):
        return -math.inf
    return float(s)


class Curve:
    """One channel: keys (n), values (n, k), in/out slopes (n, k)."""

    def __init__(self, keys, comps):
        self.t = np.array([_num(k["time"]) for k in keys])
        self.v = np.array([[_num(k["value"][c]) for c in comps] for k in keys])
        self.ins = np.array([[_num(k["inSlope"][c]) for c in comps] for k in keys])
        self.outs = np.array([[_num(k["outSlope"][c]) for c in comps] for k in keys])
        for k in keys:
            wm = int(k.get("weightedMode", 0) or 0)
            if wm != 0:
                raise ValueError("weighted tangents are not supported")

    def eval(self, times):
        t, v = self.t, self.v
        out = np.empty((len(times), v.shape[1]))
        for i, x in enumerate(times):
            if x <= t[0] or len(t) == 1:
                out[i] = v[0]
                continue
            if x >= t[-1]:
                out[i] = v[-1]
                continue
            j = int(np.searchsorted(t, x, side="right") - 1)
            t0, t1 = t[j], t[j + 1]
            dt = t1 - t0
            s = (x - t0) / dt
            p0, p1 = v[j], v[j + 1]
            m0, m1 = self.outs[j], self.ins[j + 1]
            h00 = 2 * s**3 - 3 * s**2 + 1
            h10 = s**3 - 2 * s**2 + s
            h01 = -2 * s**3 + 3 * s**2
            h11 = s**3 - s**2
            step = ~np.isfinite(m0) | ~np.isfinite(m1)
            m0f = np.where(np.isfinite(m0), m0, 0.0) * dt
            m1f = np.where(np.isfinite(m1), m1, 0.0) * dt
            val = h00 * p0 + h10 * m0f + h01 * p1 + h11 * m1f
            out[i] = np.where(step, p0, val)
        return out

    def step_jumps(self):
        """Largest value jump across constant (infinite-slope) segments."""
        worst = 0.0
        for j in range(len(self.t) - 1):
            step = ~np.isfinite(self.outs[j]) | ~np.isfinite(self.ins[j + 1])
            if step.any():
                worst = max(worst, float(np.max(np.abs((self.v[j + 1] - self.v[j])[step]))))
        return worst


class Clip:
    def __init__(self, path):
        text = open(path, encoding="utf-8").read()
        self.path = path
        self.name = re.search(r"^  m_Name: (.*)$", text, re.M).group(1).strip()
        self.sample_rate = float(re.search(r"^  m_SampleRate: (.*)$", text, re.M).group(1))
        self.legacy = int(re.search(r"^  m_Legacy: (.*)$", text, re.M).group(1))
        # clip settings block
        sm = re.search(r"^  m_AnimationClipSettings:\n((?:    .*\n)+)", text, re.M)
        self.settings = {}
        for ln in sm.group(1).splitlines():
            k, _, val = ln.strip().partition(": ")
            self.settings[k] = val
        self.start = float(self.settings["m_StartTime"])
        self.stop = float(self.settings["m_StopTime"])
        self.loop = self.settings["m_LoopTime"] == "1"
        self.has_root = int(re.search(r"^  m_HasGenericRootTransform: (.*)$", text, re.M).group(1))
        self.has_motion_floats = int(re.search(r"^  m_HasMotionFloatCurves: (.*)$", text, re.M).group(1))
        self.events = re.search(r"^  m_Events:(.*)$", text, re.M).group(1).strip()
        # parse only the runtime curve sections (skip the large editor curves)
        a = text.index("\n  m_RotationCurves:")
        b = text.index("\n  m_SampleRate:")
        doc = yaml.load(text[a:b], Loader=Loader)
        for sec in ("m_CompressedRotationCurves", "m_EulerCurves", "m_FloatCurves", "m_PPtrCurves"):
            if doc.get(sec):
                raise ValueError(f"{path}: {sec} is not empty; unsupported")
        self.rot, self.pos, self.scl = {}, {}, {}
        for sec, dst, comps in (("m_RotationCurves", self.rot, "xyzw"),
                                ("m_PositionCurves", self.pos, "xyz"),
                                ("m_ScaleCurves", self.scl, "xyz")):
            for c in doc.get(sec) or []:
                dst[c["path"]] = Curve(c["curve"]["m_Curve"], comps)

    def paths(self):
        return sorted(set(self.rot) | set(self.pos) | set(self.scl))

    def frame_times(self):
        n = int(round((self.stop - self.start) * self.sample_rate))
        ts = self.start + np.arange(n + 1) / self.sample_rate
        ts[-1] = self.stop
        return ts
