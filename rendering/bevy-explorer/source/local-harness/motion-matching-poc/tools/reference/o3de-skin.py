"""Prepare Rin FBX skin for 30 Hz EMotionFX live poses. Run in Blender's Python."""
import csv
import json
import struct
from pathlib import Path

import numpy as np
from mathutils import Matrix, Quaternion, Vector


def trs(t,q,s):
    return Matrix.LocRotScale(Vector(t),Quaternion((q[3],q[0],q[1],q[2])).normalized(),Vector(s))


def values(q): return [q.x,q.y,q.z,q.w]


def write_trs(node,m):
    t,q,s=m.decompose()
    node.pop("matrix",None)
    node.update(translation=list(t),rotation=values(q),scale=list(s))


def run():
    local=Path(__file__).resolve().parents[2]/".local"
    dest=local/"o3de-port-data"
    native=local/"o3de-native"
    meta=json.loads((dest/"meta.json").read_text())
    with (native/"rig.csv").open() as fd: rig=list(csv.DictReader(fd))
    names=[b["name"] for b in rig]
    assert [(b["name"] or "__actor__",int(b["parent"])) for b in rig]==[
        (b["name"],b["parent"]) for b in meta["joints"]], "Regenerate the O3DE motion bank from this native rig"
    raw=(dest/"Rin-source.glb").read_bytes()
    size=struct.unpack_from("<I",raw,12)[0]
    gltf=json.loads(raw[20:20+size])
    binary=bytearray(raw[28+size:])
    nodes=gltf["nodes"]
    gltf_rig={n["name"]:i for i,n in enumerate(nodes) if n.get("name") in names}
    native_index={i:names.index(name) for name,i in gltf_rig.items()}
    scene=gltf["scenes"][gltf.get("scene",0)]
    parents={child:i for i,node in enumerate(nodes) for child in node.get("children",[])}
    rest={}
    def global_matrix(i):
        if i not in rest:
            n=nodes[i]
            m=trs(n.get("translation",[0,0,0]),n.get("rotation",[0,0,0,1]),n.get("scale",[1,1,1]))
            rest[i]=global_matrix(parents[i])@m if i in parents else m
        return rest[i]
    for i in range(len(nodes)): global_matrix(i)
    base_sample=np.fromfile(native/"local-poses.f32","<f4",len(rig)*10).reshape(-1,10)
    nbind,npose=[],[]
    for j,b in enumerate(rig):
        info=meta["joints"][j]
        bind=info["bind"]
        l=trs(bind[:3],bind[3:7],bind[7:])
        a=base_sample[j]
        p=trs(a[:3],a[3:7],a[7:])
        if b["name"]=="root": p=Matrix.Identity(4)
        parent=int(b["parent"])
        nbind.append(nbind[parent]@l if parent>=0 else l)
        npose.append(npose[parent]@p if parent>=0 else p)
    # Fit the original FBX import axes from the EMotionFX bind joint positions.
    # The target scene uses native X, Z, -Y in right-handed glTF (before SDK reflection).
    to_gltf=Matrix(((1,0,0,0),(0,0,1,0),(0,-1,0,0),(0,0,0,1)))
    markers=["C_pelvis_JNT","C_head_JNT","L_knee_JNT","R_knee_JNT","L_wrist_JNT","R_wrist_JNT","L_toe_JNT","R_toe_JNT"]
    source=np.array([rest[gltf_rig[n]].translation[:] for n in markers])
    target=np.array([(to_gltf@nbind[names.index(n)]).translation[:] for n in markers])
    s,t=source.mean(axis=0),target.mean(axis=0)
    u,_,v=np.linalg.svd((source-s).T@(target-t))
    R=v.T@np.diag([1,1,np.linalg.det(v.T@u.T)])@u.T
    m=np.eye(4);m[:3,:3]=R;m[:3,3]=t-R@s
    correction=Matrix(m)
    error=max(float(np.linalg.norm(R@a+m[:3,3]-b)) for a,b in zip(source,target))
    print("Rin bind fit max distance",error,"m",flush=True)
    assert error<.004,"Rin FBX skeleton differs from the native actor"
    pose={}
    for i,j in native_index.items():
        # Same original limb positions, FBX importer can choose distinct bone local bases.
        pose[i]=to_gltf@npose[j]@nbind[j].inverted()@to_gltf.inverted()@correction@rest[i]
    world={i:pose.get(i,correction@b) for i,b in rest.items()}
    skin_joints={joint for skin in gltf["skins"] for joint in skin["joints"]}
    # Convert the FBX centimetre-scaled joints to unit-scale glTF joints.
    # The inverse bind absorbs the scale so the rendered vertices stay in place.
    skin_scale={}
    for i in skin_joints:
        matrix=world[i]
        translation, rotation, scale=matrix.decompose()
        normalized=Matrix.LocRotScale(translation,rotation,Vector((1,1,1)))
        skin_scale[i]=normalized.inverted()@matrix
        world[i]=normalized
    updated=set()
    for skin in gltf["skins"]:
        accessor_index=skin["inverseBindMatrices"]
        if accessor_index in updated:
            continue
        updated.add(accessor_index)
        accessor=gltf["accessors"][accessor_index]
        view=gltf["bufferViews"][accessor["bufferView"]]
        assert accessor["type"]=="MAT4" and accessor["componentType"]==5126
        assert accessor["count"]==len(skin["joints"])
        start=view.get("byteOffset",0)+accessor.get("byteOffset",0)
        for slot,i in enumerate(skin["joints"]):
            offset=start+slot*view.get("byteStride",64)
            inverse=Matrix(np.array(struct.unpack_from("<16f",binary,offset)).reshape(4,4).T)
            matrix=skin_scale[i]@inverse
            struct.pack_into("<16f",binary,offset,*[matrix[r][c] for c in range(4) for r in range(4)])
    scene["nodes"]=[*scene["nodes"]]
    animated=[]
    for i,n in enumerate(nodes):
        j=native_index.get(i)
        driven=j is not None and (any(v>=0 for v in meta["joints"][j]["offsets"]) or names[j]=="root")
        parent=parents.get(i)
        if driven:
            if parent is not None: nodes[parent]["children"].remove(i)
            if i not in scene["nodes"]: scene["nodes"].append(i)
            src=(to_gltf@nbind[j]@to_gltf.inverted()).to_quaternion()
            target_world=correction@rest[i]
            align=src.inverted()@target_world.to_quaternion()
            delta=src.inverted()@(target_world.translation-(to_gltf@nbind[j]).translation)
            # SDK interprets glTF using the Z reflection; emit the remaining bone basis in SDK.
            name=f"Rin_{n['name']}"
            animated.append(dict(name=name,bone=n["name"],source=j,align=[-align.x,-align.y,align.z,align.w],
                delta=[delta.x,delta.y,-delta.z]))
            n["name"]=name
        write_trs(n,world[i] if driven or parent is None else world[parent].inverted()@world[i])
    for n in nodes:
        if not n.get("children"): n.pop("children",None)
    for skin in gltf["skins"]: skin.pop("skeleton",None)
    # FBX material references authored TIFFs outside the Gem. Avoid rendering Blender's missing-image tile.
    gltf.pop("images",None)
    gltf.pop("textures",None)
    gltf.pop("samplers",None)
    for material in gltf["materials"]:
        pbr=material.get("pbrMetallicRoughness",{})
        for key in ("baseColorTexture","metallicRoughnessTexture"): pbr.pop(key,None)
        for key in ("normalTexture","occlusionTexture","emissiveTexture"): material.pop(key,None)
    gltf["asset"]["extras"]={"reference":"O3DE MotionMatching Gem Rin.fbx, native EMotionFX bind",
        "materials":"FBX base factors; external source TIFFs are absent from the Gem"}
    encoded=json.dumps(gltf,separators=(",",":")).encode()
    encoded+=b" "*((-len(encoded))%4)
    with (dest/"Rin.glb").open("wb") as fd:
        fd.write(struct.pack("<4sIIII",b"glTF",2,28+len(encoded)+len(binary),len(encoded),0x4e4f534a))
        fd.write(encoded);fd.write(struct.pack("<II",len(binary),0x004e4942));fd.write(binary)
    (dest/"o3de-skin-bind.ts").write_text("export default "+json.dumps(animated,separators=(",",":"))+"\n")
    print("Rin:",len(animated),"animated bones;",len(gltf_rig),"matched FBX joints")


if __name__=="__main__":
    run()
