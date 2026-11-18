"""Minimal GLB read/write for skeleton + animation files (no meshes)."""
import json
import struct

import numpy as np

_CT = {5126: np.float32, 5125: np.uint32, 5123: np.uint16, 5121: np.uint8}
_NC = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4, "MAT4": 16}


def read(path):
    b = open(path, "rb").read()
    magic, ver, total = struct.unpack_from("<III", b, 0)
    assert magic == 0x46546C67 and ver == 2, f"{path}: not a glTF 2 GLB"
    jl, jt = struct.unpack_from("<II", b, 12)
    assert jt == 0x4E4F534A
    j = json.loads(b[20:20 + jl])
    off = 20 + jl
    bin_ = b""
    if off < len(b):
        bl, bt = struct.unpack_from("<II", b, off)
        assert bt == 0x004E4942
        bin_ = b[off + 8:off + 8 + bl]
    return j, bin_


def accessor(j, bin_, i):
    a = j["accessors"][i]
    bv = j["bufferViews"][a["bufferView"]]
    dt = _CT[a["componentType"]]
    nc = _NC[a["type"]]
    start = bv.get("byteOffset", 0) + a.get("byteOffset", 0)
    stride = bv.get("byteStride")
    item = np.dtype(dt).itemsize * nc
    if stride and stride != item:
        raw = np.frombuffer(bin_, dtype=np.uint8, count=stride * a["count"], offset=start)
        arr = np.stack([np.frombuffer(raw[k * stride:k * stride + item].tobytes(), dtype=dt) for k in range(a["count"])])
    else:
        arr = np.frombuffer(bin_, dtype=dt, count=a["count"] * nc, offset=start).reshape(a["count"], nc)
    if a.get("normalized"):
        raise NotImplementedError("normalized accessors")
    return arr.astype(np.float64)


def node_paths(j):
    """Map node index -> slash path of names from its scene root."""
    parent = {}
    for i, n in enumerate(j["nodes"]):
        for c in n.get("children", []):
            parent[c] = i
    out = {}
    for i, n in enumerate(j["nodes"]):
        names = [n.get("name", f"#{i}")]
        p = parent.get(i)
        while p is not None:
            names.append(j["nodes"][p].get("name", f"#{p}"))
            p = parent.get(p)
        out[i] = "/".join(reversed(names))
    return out


def animations(path):
    """Return {anim_name: {node_path: {trs: (times, values, interpolation)}}} and the json."""
    j, bin_ = read(path)
    paths = node_paths(j)
    res = {}
    for a in j.get("animations", []):
        d = {}
        for ch in a["channels"]:
            s = a["samplers"][ch["sampler"]]
            t = accessor(j, bin_, s["input"])[:, 0]
            v = accessor(j, bin_, s["output"])
            d.setdefault(paths[ch["target"]["node"]], {})[ch["target"]["path"]] = (t, v, s.get("interpolation", "LINEAR"))
        res[a.get("name")] = d
    return res, j


def sample(track, times):
    """Evaluate a glTF sampler (LINEAR/STEP; rotation slerp) at times."""
    t, v, interp = track
    out = np.empty((len(times), v.shape[1]))
    for i, x in enumerate(times):
        if x <= t[0] or len(t) == 1:
            out[i] = v[0]
            continue
        if x >= t[-1]:
            out[i] = v[-1]
            continue
        k = int(np.searchsorted(t, x, side="right") - 1)
        if interp == "STEP":
            out[i] = v[k]
            continue
        s = (x - t[k]) / (t[k + 1] - t[k])
        a, b = v[k], v[k + 1]
        if v.shape[1] == 4:
            out[i] = slerp(a, b, s)
        else:
            out[i] = a + (b - a) * s
    return out


def slerp(a, b, s):
    d = float(np.dot(a, b))
    if d < 0:
        b, d = -b, -d
    if d > 0.9995:
        r = a + (b - a) * s
        return r / np.linalg.norm(r)
    th = np.arccos(d)
    return (np.sin((1 - s) * th) * a + np.sin(s * th) * b) / np.sin(th)


def write(path, gltf, chunks):
    """gltf: json dict whose single buffer is the concatenation of chunks (bytes, 4-aligned)."""
    binb = b"".join(chunks)
    gltf["buffers"] = [{"byteLength": len(binb)}]
    js = json.dumps(gltf, separators=(",", ":")).encode("utf-8")
    js += b" " * ((4 - len(js) % 4) % 4)
    binb += b"\0" * ((4 - len(binb) % 4) % 4)
    total = 12 + 8 + len(js) + 8 + len(binb)
    with open(path, "wb") as f:
        f.write(struct.pack("<III", 0x46546C67, 2, total))
        f.write(struct.pack("<II", len(js), 0x4E4F534A))
        f.write(js)
        f.write(struct.pack("<II", len(binb), 0x004E4942))
        f.write(binb)
