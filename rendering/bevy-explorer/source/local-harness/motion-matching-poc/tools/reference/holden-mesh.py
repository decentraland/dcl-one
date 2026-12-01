"""Convert the reference character's vertices, skin, and bind pose to glTF."""
import json
import struct
import sys
from pathlib import Path

from mathutils import Matrix, Quaternion, Vector

source, target = map(Path, sys.argv[sys.argv.index('--') + 1:])
raw = source.read_bytes()
offset = 0


def take(kind, n):
    global offset
    values = struct.unpack_from('<' + str(n) + kind, raw, offset)
    offset += struct.calcsize('<' + str(n) + kind)
    return values


def array(kind, width):
    n, = take('i', 1)
    values = take(kind, n * width)
    return [values[i:i + width] for i in range(0, len(values), width)]


def table(kind):
    rows, columns = take('i', 2)
    assert columns == 4
    values = take(kind, rows * columns)
    return [values[i:i+columns] for i in range(0, len(values), columns)]


positions = array('f', 3)
normals = array('f', 3)
uv = array('f', 2)
indices = array('H', 1)
weights = table('f')
joints = table('H')
bind_positions = [Vector(v) for v in array('f', 3)]
bind_rotations = [Quaternion((w, x, y, z)).normalized() for w, x, y, z in array('f', 4)]
assert offset == len(raw) and len(bind_positions) == len(bind_rotations) == 23

binary, views, accessors = bytearray(), [], []


def attribute(values, dtype, code, kind, bounds=False):
    start = len(binary)
    for row in values:
        binary.extend(struct.pack('<' + code * len(row), *row))
    views.append(dict(buffer=0, byteOffset=start, byteLength=len(binary) - start))
    binary.extend(bytes(-len(binary) % 4))
    accessor = dict(bufferView=len(views)-1, componentType=dtype, count=len(values), type=kind)
    if bounds:
        accessor.update(min=list(map(min, zip(*values))), max=list(map(max, zip(*values))))
    accessors.append(accessor)
    return len(accessors)-1


nodes = [dict(name='HoldenMesh', mesh=0, skin=0)]
bind_inverse = []
for i, (pos, rot) in enumerate(zip(bind_positions, bind_rotations)):
    nodes.append(dict(name=f'Joint_{i:02}', translation=list(pos), rotation=[rot.x, rot.y, rot.z, rot.w]))
    transform = Matrix.Translation(pos) @ rot.to_matrix().to_4x4()
    bind_inverse.append([v for row in transform.inverted().transposed() for v in row])

prim = dict(attributes=dict(POSITION=attribute(positions,5126,'f','VEC3',True),
                            NORMAL=attribute(normals,5126,'f','VEC3'),
                            TEXCOORD_0=attribute(uv,5126,'f','VEC2'),
                            JOINTS_0=attribute(joints,5123,'H','VEC4'),
                            WEIGHTS_0=attribute(weights,5126,'f','VEC4')),
            indices=attribute(indices,5123,'H','SCALAR'), material=0)
inverse = attribute(bind_inverse,5126,'f','MAT4')
doc = dict(asset=dict(version='2.0', copyright='Daniel Holden / OrangeDuck Motion Matching demo'),
           scene=0, scenes=[dict(nodes=list(range(len(nodes))))], nodes=nodes,
           meshes=[dict(primitives=[prim])], skins=[dict(joints=list(range(1,len(nodes))),inverseBindMatrices=inverse)],
           materials=[dict(pbrMetallicRoughness=dict(baseColorFactor=[.88,.88,.84,1],metallicFactor=0,roughnessFactor=1))],
           accessors=accessors,bufferViews=views,buffers=[dict(byteLength=len(binary))])
encoded = json.dumps(doc,separators=(',',':')).encode()
encoded += b' ' * (-len(encoded) % 4)
target.write_bytes(struct.pack('<4s4I',b'glTF',2,28+len(encoded)+len(binary),len(encoded),0x4e4f534a) +
                   encoded + struct.pack('<2I',len(binary),0x004e4942) + binary)
