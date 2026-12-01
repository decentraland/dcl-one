"""Bake the 30 Hz EMotionFX actor poses onto the real DCL avatar in Blender."""
import csv
import json
import runpy
from pathlib import Path

import numpy as np
from mathutils import Quaternion, Vector


def quat_mul(a,b):
    xyz=a[:,3,None]*b[:,:3]+b[:,3,None]*a[:,:3]+np.cross(a[:,:3],b[:,:3])
    w=a[:,3]*b[:,3]-np.sum(a[:,:3]*b[:,:3],axis=1)
    return np.column_stack((xyz,w))


def rotate(q,v):
    cross=np.cross(q[:,:3],v)
    return v+2*(q[:,3,None]*cross+np.cross(q[:,:3],cross))


def model_space(raw, parents, needed, extraction):
    pos,rot,scale={},{},{}
    for j,p in enumerate(parents):
        if j not in needed: continue
        local=raw[:,j,:]
        xyz,quat,s=local[:,:3],local[:,3:7],local[:,7:]
        if j==extraction:
            xyz=np.zeros_like(xyz)
            quat=np.zeros_like(quat)
            quat[:,3]=1
        if p>=0:
            xyz=pos[p]+rotate(rot[p],xyz*scale[p])
            quat=quat_mul(rot[p],quat)
            s=scale[p]*s
        pos[j],rot[j],scale[j]=xyz,quat/np.linalg.norm(quat,axis=1)[:,None],s
    return pos,rot


def basis_vector(v): return [-v[0],v[2],v[1]]
def basis_quat(q): return Quaternion((q[3],-q[0],q[2],q[1])).normalized()


def main():
    common=runpy.run_path(str(Path(__file__).with_name("player-clips.py")))
    local=common["local"]
    source=local/"o3de-native"
    output=local/"o3de-port-data"
    output.mkdir(exist_ok=True)
    with (source/"rig.csv").open() as f: bones=list(csv.DictReader(f))
    with (source/"clips.csv").open() as f: clips=list(csv.DictReader(f))
    names=[b["name"] for b in bones]
    parents=[int(b["parent"]) for b in bones]
    bind=np.array([[float(b[k]) for k in "tx ty tz qx qy qz qw sx sy sz".split()] for b in bones])
    mapped={"Hips":"C_pelvis_JNT","Spine":"C_spine_01_JNT","Spine1":"C_spine_02_JNT",
            "Spine2":"C_spine_04_JNT","Neck":"C_neck_01_JNT","Head":"C_head_JNT"}
    for target,side in (("Left","L"),("Right","R")):
        for target_part,native_part in (("Shoulder","clavicle"),("Arm","arm"),("ForeArm","elbow"),("Hand","wrist"),
            ("UpLeg","leg"),("Leg","knee"),("Foot","foot"),("ToeBase","toe")):
            mapped[target+target_part]=f"{side}_{native_part}_JNT"
    source_indices=[names.index(mapped[n.removeprefix("Avatar_")]) for n in common["names"]]
    needed=set(source_indices)
    for j in source_indices:
        while parents[j]>=0:
            j=parents[j]
            needed.add(j)
    extraction=names.index("root")
    pos,rot=model_space(bind[None,:,:],parents,needed,extraction)
    reference_leg=sum(float(np.linalg.norm(pos[names.index(a)][0]-pos[names.index(b)][0])) for a,b in
            (("L_leg_JNT","L_knee_JNT"),("L_knee_JNT","L_foot_JNT")))
    target_leg=sum(Vector(common["bind"][common["names"].index("Avatar_Left"+part)]["offset"]).length for part in ("Leg","Foot"))
    inverses=[]
    for i in range(len(bones)):
        q=basis_quat(rot[i][0]).inverted() if i in rot else Quaternion()
        inverses.append([q.x,q.y,q.z,q.w])
    rest=dict(scale=target_leg/reference_leg,rotations=inverses,correction=[0,0,0,1])
    (output/"o3de-bind.ts").write_text("export const source = "+json.dumps(source_indices)
        +"\nexport const rest = "+json.dumps(rest,separators=(",",":"))+"\n")
    rig,sample=common["rig_and_sampler"](7,source_indices,rest)
    frames=int(clips[-1]["first"])+int(clips[-1]["count"])
    poses=np.memmap(source/"local-poses.f32","<f4","r",shape=(frames,len(bones),10))
    manifest=[]
    for clip in clips:
        take,base,count=(int(clip[k]) for k in ("motion","first","count"))
        for entry in range(0,count-1,600):
            start=max(0,entry-4)
            end=min(entry+604,count-1)
            p,q=model_space(poses[base+start:base+end+1],parents,needed,extraction)
            motion=[]
            for frame in range(end-start+1):
                positions={j:Vector(basis_vector(p[j][frame])) for j in source_indices}
                rotations={j:basis_quat(q[j][frame]) for j in source_indices}
                motion.append(sample.world(positions,rotations))
            key=f"mm_o3de_{take}_{entry}"
            common["bake"].export_clip(rig,key,motion,rate=30,destination=common["output"],
                credit="Open 3D Engine Motion Matching Gem, Rin EMotionFX actor and native motion set")
            manifest.append(dict(key=key,take=take,first=base+start,entry=base+entry,last=base+end,rate=30))
        print(f"Rin take {take+1}/{len(clips)}",flush=True)
    (output/"player-clips.json").write_text(json.dumps(manifest,separators=(",",":")))


if __name__=="__main__":
    main()
