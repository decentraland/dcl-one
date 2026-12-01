"""Compare live GLB skinning with native EMotionFX bone matrices across all 17 takes."""
import csv
import json
import struct
from pathlib import Path

import numpy as np
from scipy.spatial.transform import Rotation


def read_glb(path):
    raw=path.read_bytes()
    length=struct.unpack_from("<I",raw,12)[0]
    return json.loads(raw[20:20+length]),raw[28+length:]


def trs(t,q,s):
    m=np.eye(4)
    m[:3,:3]=Rotation.from_quat(q).as_matrix()*s
    m[:3,3]=t
    return m


def world(gltf,override=None):
    mats={}
    def visit(i,parent):
        n=gltf["nodes"][i]
        m=parent@trs(n.get("translation",[0,0,0]),n.get("rotation",[0,0,0,1]),n.get("scale",[1,1,1]))
        if override and i in override: m=override[i]
        mats[i]=m
        for child in n.get("children",[]): visit(child,m)
    for root in gltf["scenes"][gltf.get("scene",0)]["nodes"]: visit(root,np.eye(4))
    return mats


def run():
    local=Path(__file__).resolve().parents[2]/".local"
    dest=local/"o3de-port-data"
    source,source_payload=read_glb(dest/"Rin-source.glb")
    model,payload=read_glb(dest/"Rin.glb")
    links=json.loads((dest/"o3de-skin-bind.ts").read_text().removeprefix("export default "))
    info=json.loads((dest/"meta.json").read_text())
    rig=info["joints"]
    poses=np.memmap(local/"o3de-native/local-poses.f32","<f4","r").reshape(-1,len(rig),10)
    by_name={b["name"]:j for j,b in enumerate(rig)}
    by_node={i:by_name[n["name"]] for i,n in enumerate(source["nodes"]) if n["name"] in by_name}
    reverse={n["name"]:i for i,n in enumerate(model["nodes"])}
    parent=[b["parent"] for b in rig]
    def actor(data):
        rows=[]
        for i,a in enumerate(data):
            m=trs(a[:3],a[3:7],a[7:])
            if rig[i]["name"]=="root": m=np.eye(4)
            rows.append(rows[parent[i]]@m if parent[i]>=0 else m)
        return np.array(rows)
    bind=actor([b["bind"] for b in rig])
    B=np.array([[1,0,0,0],[0,0,1,0],[0,-1,0,0],[0,0,0,1]])
    S=np.diag([1,1,-1,1])
    src_pose=world(source)
    # Recover the one rigid import correction from the original armature wrapper.
    anchor=source["scenes"][0]["nodes"][0]
    fit=world(model)[anchor]@np.linalg.inv(src_pose[anchor])
    rest=np.zeros((len(model["nodes"]),4,4))
    for i,j in by_node.items(): rest[i]=np.linalg.inv(B@bind[j])@fit@src_pose[i]
    types={5121:"u1",5123:"<u2",5125:"<u4",5126:"<f4"}
    def accessor(index, document=model, data=payload):
        a=document["accessors"][index];v=document["bufferViews"][a["bufferView"]]
        dtype=np.dtype(types[a["componentType"]])
        lanes={"VEC3":3,"VEC4":4,"MAT4":16}[a["type"]]
        return np.ndarray((a["count"],lanes),dtype,data,
              offset=v.get("byteOffset",0)+a.get("byteOffset",0),strides=(v.get("byteStride",dtype.itemsize*lanes),dtype.itemsize))
    markers=[]
    for n in model["nodes"]:
        if "mesh" not in n: continue
        skin=model["skins"][n["skin"]]
        original_skin=source["skins"][n["skin"]]
        assert original_skin["joints"]==skin["joints"]
        ib=accessor(skin["inverseBindMatrices"]).reshape(-1,4,4).transpose(0,2,1)
        unscaled=accessor(original_skin["inverseBindMatrices"],source,source_payload).reshape(-1,4,4).transpose(0,2,1)
        for p in model["meshes"][n["mesh"]]["primitives"]:
            a=p["attributes"]; xyz,joint,weights=(accessor(a[k]) for k in ("POSITION","JOINTS_0","WEIGHTS_0"))
            for vertex in np.linspace(0,len(xyz)-1,8).astype(int):
                point=np.append(xyz[vertex],1)
                markers.append([(skin["joints"][j],ib[j]@point,unscaled[j]@point,w)
                                for j,w in zip(joint[vertex],weights[vertex]) if w>0])
    square=worst=count=0
    with (local/"o3de-native/clips.csv").open() as f: clips=list(csv.DictReader(f))
    for clip in clips:
        first,n=int(clip["first"]),int(clip["count"])
        for j in np.linspace(first,first+n-1,7).astype(int):
            m=actor(poses[j])
            expected={i:B@m[k]@rest[i] for i,k in by_node.items()}
            active={}
            for b in links:
                k=b["source"]; q=B@m[k]@B.T
                sdk=S@q@S
                pos=sdk[:3,3]+sdk[:3,:3]@b["delta"]
                orient=Rotation.from_matrix(sdk[:3,:3])*Rotation.from_quat(b["align"])
                active[reverse[b["name"]]]=S@trs(pos,orient.as_quat(),[1,1,1])@S
            actual=world(model,active)
            for vertex in markers:
                delta=sum((actual[i]@p-expected[i]@native)*w for i,p,native,w in vertex)[:3]
                error=np.linalg.norm(delta)
                square+=error*error; worst=max(worst,error); count+=1
    rms=np.sqrt(square/count)
    print(json.dumps(dict(takes=len(clips),frames=7*len(clips),verticesPerFrame=len(markers),
        comparisons=count,rmsMm=rms*1000,worstMm=worst*1000)))
    assert rms<.002 and worst<.009, "Skinned FBX differs from native EMotionFX matrices"


if __name__=="__main__":
    run()
