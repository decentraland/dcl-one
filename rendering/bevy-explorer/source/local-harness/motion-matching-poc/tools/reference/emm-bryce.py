"""Convert Unity's Bryce mesh, skin and target bind to a GLB with controllable humanoid nodes."""
import io
import json
import struct
import sys
from pathlib import Path

import numpy as np
from PIL import Image
from scipy.spatial.transform import Rotation


def build(local,model="Bryce"):
    if model not in ("Joe","Bryce"):
        raise ValueError("Expected Joe or Bryce")
    joe=model=="Joe"
    prefix=model.lower()
    folder=local/("ponton-port-data" if joe else "emm-port-data")
    data=json.loads((folder/(prefix+".json")).read_text())
    source=local/("ponton-reference/Assets/Examples/Assets/Models/Joe" if joe else "emm-capture/Unity/Assets/EnvironmentMotionMatching/Assets/Models/Bryce")
    reflect=np.diag([1.,1.,-1.,1.])
    gltf=dict(asset=dict(version="2.0",generator="UPC-ViRVIG EMM Unity mesh export"),
              scene=0,scenes=[dict(nodes=[])],nodes=[],skins=[],meshes=[],
              buffers=[],bufferViews=[],accessors=[],textures=[],images=[],materials=[])
    binary=bytearray()

    def view(raw):
        binary.extend(bytes((-len(binary))%4))
        index=len(gltf["bufferViews"])
        gltf["bufferViews"].append(dict(buffer=0,byteOffset=len(binary),byteLength=len(raw)))
        binary.extend(raw)
        return index

    def accessor(values,kind,include_bounds=False):
        component={("f",4):5126,("u",4):5125,("u",2):5123}[(values.dtype.kind, values.dtype.itemsize)]
        index=len(gltf["accessors"])
        item=dict(bufferView=view(values.tobytes()),componentType=component,type=kind,count=len(values))
        if include_bounds:
            item.update(min=values.min(axis=0).tolist(),max=values.max(axis=0).tolist())
        gltf["accessors"].append(item)
        return index

    materials=[("Ch33_body","1001"),("Ch33_hair","1002")] if joe else [("Ch42_Body","1001"),("Ch42_Hair","1002")]
    for name,udim in materials:
        image=Image.open(source/f"{name[:4]}_{udim}_Diffuse.png").convert("RGBA")
        image.thumbnail((1024,1024),Image.Resampling.LANCZOS)
        stream=io.BytesIO()
        alpha=image.getchannel("A").getextrema()[0]<255
        image.save(stream,"PNG") if alpha else image.convert("RGB").save(stream,"JPEG",quality=90)
        i=len(gltf["materials"])
        gltf["images"].append(dict(bufferView=view(stream.getvalue()),mimeType="image/png" if alpha else "image/jpeg"))
        gltf["textures"].append(dict(source=i))
        gltf["materials"].append(dict(name=name,doubleSided=True,alphaMode="MASK" if alpha else "OPAQUE",
            pbrMetallicRoughness=dict(baseColorTexture=dict(index=i),metallicFactor=0,roughnessFactor=.75)))

    bones=data["bones"]
    worlds=[np.array(b["world"]).reshape(4,4).T for b in bones]
    roots=gltf["scenes"][0]["nodes"]
    links=[]
    mapped_indices={}
    for i,bone in enumerate(bones):
        parent=bone["parent"]
        controlled=bone["source"]>=0
        absolute=controlled or parent<0
        m=worlds[i] if absolute else np.linalg.solve(worlds[parent],worlds[i])
        m=reflect@m@reflect
        scale=np.linalg.norm(m[:3,:3],axis=0)
        rotation=Rotation.from_matrix(m[:3,:3]/scale).as_quat()
        name=("Joe_" if joe else "EMM_")+str(i)+"_"+bone["name"]
        gltf["nodes"].append(dict(name=name,translation=m[:3,3].tolist(),rotation=rotation.tolist(),scale=scale.tolist()))
        if absolute: roots.append(i)
        else: gltf["nodes"][parent].setdefault("children",[]).append(i)
        if controlled:
            mapped_indices[i]=len(links)
            links.append(dict(name=name,source=bone["source"],parent=mapped_indices.get(bone["controlledParent"],-1),
                align=bone["align"],offset=[bone["offset"][k] for k in "xyz"],scale=scale.tolist()))
    for i,desc in enumerate(data["meshes"]):
        verts=desc["verts"]
        with (folder/f"{prefix}-{i}.bin").open("rb") as stream:
            def array(dtype, lanes): return np.fromfile(stream,dtype,count=verts*lanes).reshape(verts,lanes)
            pos,norm,uv,joints,weights=array("<f4",3),array("<f4",3),array("<f4",2),array("<u2",4),array("<f4",4)
            pos[:,2]*=-1
            norm[:,2]*=-1
            uv[:,1]=1-uv[:,1]
            attrs=dict(POSITION=accessor(pos,"VEC3",True),NORMAL=accessor(norm,"VEC3"),
                TEXCOORD_0=accessor(uv,"VEC2"),JOINTS_0=accessor(joints,"VEC4"),WEIGHTS_0=accessor(weights,"VEC4"))
            primitives=[]
            for n,mat in zip(desc["submeshes"],desc["materials"]):
                tris=np.fromfile(stream,"<u4",count=n).reshape(-1,3)
                a,b,c=pos[tris[:,0]],pos[tris[:,1]],pos[tris[:,2]]
                signed=np.sum(np.cross(b-a,c-a)*norm[tris[:,0]],axis=1)
                if np.count_nonzero(signed>0)<np.count_nonzero(signed<0): tris=tris[:,[0,2,1]]
                triangles=tris.ravel().astype("<u2" if verts<65536 else "<u4")
                material=next(j for j,m in enumerate(gltf["materials"]) if m["name"]==mat)
                primitives.append(dict(attributes=attrs,indices=accessor(triangles,"SCALAR"),material=material))
            assert not stream.read(1)
        ib=np.array(desc["inverseBind"]).reshape(-1,4,4)
        gltf["skins"].append(dict(joints=desc["joints"],inverseBindMatrices=accessor((reflect@ib@reflect).astype("<f4"),"MAT4")))
        gltf["meshes"].append(dict(primitives=primitives))
        roots.append(len(gltf["nodes"]))
        gltf["nodes"].append(dict(name=f"{model}Mesh{i}",mesh=i,skin=i))
    gltf["buffers"]=[dict(byteLength=len(binary))]
    encoded=json.dumps(gltf,separators=(",",":")).encode()
    encoded+=b" "*((-len(encoded))%4)
    binary.extend(bytes((-len(binary))%4))
    with (folder/(model+".glb")).open("wb") as stream:
        stream.write(struct.pack("<4sIIII",b"glTF",2,28+len(encoded)+len(binary),len(encoded),0x4e4f534a))
        stream.write(encoded)
        stream.write(struct.pack("<II",len(binary),0x004e4942))
        stream.write(binary)
    (folder/(prefix+"-bind.ts")).write_text("export default "+json.dumps(links,separators=(",",":"))+"\n"
        +"export const floor = "+json.dumps(data["toeSoleOffset"] if data["toeCorrection"] else None)+"\n")
    print(len(links),"controlled bones,",len(bones),"skin nodes,",len(binary),"payload bytes")


if __name__=="__main__":
    build(Path(sys.argv[1]) if len(sys.argv)>1 else Path(__file__).resolve().parents[2]/".local",
          sys.argv[2] if len(sys.argv)>2 else "Bryce")
