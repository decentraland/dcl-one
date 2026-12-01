"""Pack Ch24 as skinned glTF from the mesh and bind poses loaded by the Unity importer."""
import io
import json
import math
import struct
from pathlib import Path
from PIL import Image

root = Path(__file__).resolve().parents[2]
folder = root / '.local/carousel-data'
layout = json.loads((folder / 'skin-layout.json').read_text())
raw = io.BytesIO((folder / 'skin.raw').read_bytes())
binary, views, accessors = bytearray(), [], []

def quat(a, b):
    x,y,z,w = a
    i,j,k,l = b
    return [w*i+x*l+y*k-z*j, w*j+y*l+z*i-x*k, w*k+z*l+x*j-y*i, w*l-x*i-y*j-z*k]

def invert(q):
    return [-q[0],-q[1],-q[2],q[3]]

def rotation(q,p):
    return quat(quat(q,[*p,0]),invert(q))[:3]

def view(data):
    start=len(binary)
    binary.extend(data)
    views.append(dict(buffer=0,byteOffset=start,byteLength=len(data)))
    binary.extend(bytes(-len(binary)%4))
    return len(views)-1

def attr(rows,fmt,kind,bounds=False):
    pack=struct.Struct('<'+fmt*len(rows[0]))
    payload=b''.join(pack.pack(*r) for r in rows)
    a=dict(bufferView=view(payload),componentType={'f':5126,'I':5125,'H':5123}[fmt],count=len(rows),type=kind)
    if bounds:
        a.update(min=list(map(min,zip(*rows))),max=list(map(max,zip(*rows))))
    accessors.append(a)
    return len(accessors)-1

def read(n,code):
    layout=struct.Struct('<'+code)
    return list(layout.iter_unpack(raw.read(n*layout.size)))

nodes,roots,bind=[],[],[]
bones=layout['bones']
for i,b in enumerate(bones):
    parent=b['parent'];p=b['point'];q=b['rotation']
    if parent>=0:
        inv=invert(bones[parent]['rotation'])
        offset=rotation(inv,[a-b for a,b in zip(p,bones[parent]['point'])])
        local=quat(inv,q)
    else:
        offset=p;local=q
    driven=b['source']>=0
    name=f'Ch24_{i:02}'
    bind.append(dict(name=name,parent=parent,offset=offset,local=local,source=b['source'],correction=b['correction']))
    # Flatten only driven joints. Fingers and toes keep their authored parenting.
    if driven or parent<0: roots.append(i)
    else: nodes[parent].setdefault('children',[]).append(i)
    pos=p if driven else offset
    rot=q if driven else local
    nodes.append(dict(name=name,translation=[pos[0],pos[1],-pos[2]],rotation=[-rot[0],-rot[1],rot[2],rot[3]]))

diffuse=next((root / '.local/carousel-upstream/mm_demo/Assets/MotionMatching/Demo/Characters').rglob('*_Diffuse.png'))
with Image.open(diffuse) as image:
    image.thumbnail((1024,1024),Image.Resampling.LANCZOS)
    jpeg=io.BytesIO(); image.convert('RGB').save(jpeg,'JPEG',quality=92)
imageview=view(jpeg.getvalue())
meshes,skins=[],[]
for index,m in enumerate(layout['meshes']):
    n=m['vertices']
    pos=[(x,y,-z) for x,y,z in read(n,'fff')]
    normals=[(x,y,-z) for x,y,z in read(n,'fff')]
    uv=[(u,1-v) for u,v in read(n,'ff')]
    joints=read(n,'HHHH')
    weights=read(n,'ffff')
    attributes=dict(POSITION=attr(pos,'f','VEC3',True),NORMAL=attr(normals,'f','VEC3'),TEXCOORD_0=attr(uv,'f','VEC2'),
                    JOINTS_0=attr(joints,'H','VEC4'),WEIGHTS_0=attr(weights,'f','VEC4'))
    primitives=[]
    for tri_count in m['triangles']:
        triangles=read(tri_count//3,'III')
        alignment=0
        for a,b,c in triangles:
            u=[pos[b][i]-pos[a][i] for i in range(3)]
            v=[pos[c][i]-pos[a][i] for i in range(3)]
            cross=[u[1]*v[2]-u[2]*v[1],u[2]*v[0]-u[0]*v[2],u[0]*v[1]-u[1]*v[0]]
            alignment+=sum(cross[i]*normals[a][i] for i in range(3))
        indices=[(i,) for a,b,c in triangles for i in ((a,b,c) if alignment>=0 else (a,c,b))]
        primitives.append(dict(attributes=attributes,indices=attr(indices,'I','SCALAR'),material=0))
    inverse=[tuple(value*(-1 if (i%4==2)!=(i//4==2) else 1) for i,value in enumerate(row))
             for row in read(len(m['joints']),'f'*16)]
    skins.append(dict(joints=m['joints'],inverseBindMatrices=attr(inverse,'f','MAT4')))
    meshes.append(dict(primitives=primitives))
    roots.append(len(nodes));nodes.append(dict(name=f'Ch24Mesh{index}',mesh=index,skin=index))
assert raw.read()==b''
doc=dict(asset=dict(version='2.0',generator='Carousel native Ch24'),scene=0,scenes=[dict(nodes=roots)],nodes=nodes,
         skins=skins,meshes=meshes,images=[dict(bufferView=imageview,mimeType='image/jpeg')],textures=[dict(source=0)],
         materials=[dict(pbrMetallicRoughness=dict(baseColorTexture=dict(index=0),roughnessFactor=1,metallicFactor=0))],
         accessors=accessors,bufferViews=views,buffers=[dict(byteLength=len(binary))])
encoded=json.dumps(doc,separators=(',',':')).encode()
encoded+=b' '*(-len(encoded)%4)
(folder/'ch24.glb').write_bytes(struct.pack('<4s4I',b'glTF',2,28+len(encoded)+len(binary),len(encoded),0x4E4F534A)+
                               encoded+struct.pack('<2I',len(binary),0x004E4942)+binary)
(folder/'ch24-bind.json').write_text(json.dumps(bind,separators=(',',':')))
print(len(nodes),'nodes,',sum(b['source']>=0 for b in bind),'animated nodes, GLB', (folder/'ch24.glb').stat().st_size,'bytes')
