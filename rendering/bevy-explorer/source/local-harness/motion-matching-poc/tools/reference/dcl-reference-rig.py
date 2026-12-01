"""Prepare the Explorer BaseMale mesh and bind poses for scene-side bone retargeting."""
import json
from math import atan2
from pathlib import Path
import struct
import sys

from mathutils import Matrix, Quaternion, Vector

source, simple_db, holden_bin, ponton_bind, voxell_source, voxell_data, output = map(
    Path, sys.argv[sys.argv.index('--')+1:])
output.mkdir(parents=True, exist_ok=True)


def read_glb(path):
    raw = path.read_bytes()
    length = struct.unpack_from('<I',raw,12)[0]
    return json.loads(raw[20:20+length]), raw[20+length:]


def write_glb(path, doc, binary):
    blob = json.dumps(doc,separators=(',',':')).encode()
    blob += b' ' * (-len(blob) % 4)
    header = struct.pack('<4s4I',b'glTF',2,20+len(blob)+len(binary),len(blob),0x4e4f534a)
    path.write_bytes(header+blob+binary)


doc, binary = read_glb(source)
root = doc['scenes'][doc.get('scene',0)]['nodes'][0]
nodes = doc['nodes']
world, parents = {}, {}


def read_node(index, parent):
    props = nodes[index]
    t = Vector(props.get('translation',(0,0,0)))
    x,y,z,w = props.get('rotation',(0,0,0,1))
    s = Vector(props.get('scale',(1,1,1)))
    local = Matrix.LocRotScale(t,Quaternion((w,x,y,z)),s)
    parents[index] = parent
    world[index] = world[parent] @ local if parent is not None else local
    for child in props.get('children',[]):
        read_node(child,index)


read_node(root,None)
simple_order = ('Hips LHipJoint LeftUpLeg LeftLeg LeftFoot LeftToeBase Site RHipJoint RightUpLeg RightLeg '
                'RightFoot RightToeBase Site LowerBack Spine Spine1 Neck Neck1 Head Site LeftShoulder '
                'LeftArm LeftForeArm LeftHand LeftFingerBase LeftHandIndex1 Site LThumb Site RightShoulder '
                'RightArm RightForeArm RightHand RightFingerBase RightHandIndex1 Site RThumb Site').split()
holden_order = ('Entity Hips LeftUpLeg LeftLeg LeftFoot LeftToeBase RightUpLeg RightLeg RightFoot RightToeBase '
                 'Spine Spine1 Spine2 Neck Head LeftShoulder LeftArm LeftForeArm LeftHand RightShoulder RightArm '
                 'RightForeArm RightHand').split()
ponton = json.loads(ponton_bind.read_text())
voxell = json.loads(voxell_data.read_text(encoding='utf-8'))
voxell_order = [joint['name'] for joint in voxell['joints']]
ponton_names = {'Spine':'Chest', 'Spine1':'Chest2', 'Spine2':'Chest3'}
ponton_names.update({side+a:side+b for side in ('Left','Right') for a,b in (
    ('Shoulder','Collar'),('Arm','Shoulder'),('ForeArm','Elbow'),('Hand','Wrist'),
    ('UpLeg','Hip'),('Leg','Knee'),('Foot','Ankle'),('ToeBase','Toe'))})
mapping = {'Hips': ('Hips','Hips'), 'Spine': ('LowerBack','Spine'), 'Spine1': ('Spine','Spine1'),
           'Spine2': ('Spine1','Spine2'), 'Neck': ('Neck1','Neck'), 'Head': ('Head','Head')}
for side in ('Left','Right'):
    for suffix in ('UpLeg','Leg','Foot','ToeBase','Shoulder','Arm','ForeArm','Hand'):
        key = side+suffix
        mapping[key] = (key,key)
by_name = {n['name'].removeprefix('Avatar_'):i for i,n in enumerate(nodes) if n['name'].startswith('Avatar_')}
indices = []


def walk(index):
    if index in by_name.values() and nodes[index]['name'][7:] in mapping:
        indices.append(index)
    for child in nodes[index].get('children',[]):
        walk(child)


walk(root)
basis = []


def quat_values(q):
    return [q.x,q.y,q.z,q.w]


def linear_color(srgb):
    return [v/12.92 if v <= .04045 else ((v+.055)/1.055)**2.4 for v in srgb] + [1]


for index in indices:
    name = nodes[index]['name'][7:]
    p = parents[index]
    while p is not None and p not in indices:
        p = parents[p]
    base_pos, base_rot, _ = world[index].decompose()
    offset = world[p].to_quaternion().inverted() @ (base_pos-world[p].translation) if p is not None else Vector()
    a,b = mapping[name]
    basis.append(dict(name=nodes[index]['name'], parent=indices.index(p) if p is not None else -1,
                      position=list(base_pos), rotation=quat_values(base_rot), offset=list(offset),
                      source=[simple_order.index(a),holden_order.index(b),ponton['names'].index(ponton_names.get(name,name)),
                              voxell_order.index('Model_'+name)]))

# Attach animated joints directly to the scene root in the GLB. Their bind transforms keep
# the same world values, including the armature's original centimeter-to-meter conversion.
for index in indices:
    nodes[parents[index]]['children'].remove(index)
    pos, rot, scale = world[index].decompose()
    # The original local centimeter skin scale is part of the inverse bind contract.
    nodes[index].update(translation=list(pos), rotation=quat_values(rot), scale=list(scale))
doc['scenes'][doc.get('scene',0)]['nodes'].extend(indices)
doc.pop('animations',None)
# Apply the built-in Explorer profile tints to the base wearable textures.
for material in doc['materials']:
    if material['name'].startswith('AvatarSkin_MAT'):
        material['pbrMetallicRoughness']['baseColorFactor'] = linear_color((.6,.462,.356))
    elif material['name'].startswith('Hair_MAT'):
        material['pbrMetallicRoughness']['baseColorFactor'] = linear_color((.283,.142,0))
write_glb(output/'DclRetarget.glb', doc, binary)

raw = simple_db.read_bytes()[:356+38*28]
assert struct.unpack_from('<I',raw,8)[0]==38
simple_points = []
for i in range(38):
    p,x,y,z = struct.unpack_from('<iddd',raw,356+i*28)
    assert p<i
    simple_points.append(Vector((x,y,z)) + (simple_points[p] if p>=0 else Vector()))
def take_bind(path):
    from io import BytesIO
    fd = BytesIO(path.read_bytes())
    for stride,table in ((12,False),(12,False),(8,False),(2,False),(4,True),(2,True)):
        n,=struct.unpack('<i',fd.read(4))
        if table:
            n *= struct.unpack('<i',fd.read(4))[0]
        fd.seek(n*stride,1)
    n,=struct.unpack('<i',fd.read(4))
    assert n==23
    points = [Vector(struct.unpack('<3f',fd.read(12))) for _ in range(n)]
    assert struct.unpack('<i',fd.read(4))[0]==n
    rotations = [Quaternion(struct.unpack('<4f',fd.read(16))) for _ in range(n)]
    return points, rotations


holden_points, holden_rots = take_bind(holden_bin)
leg = ('LeftUpLeg','LeftLeg','LeftFoot')
dcl_length = sum((world[by_name[a]].translation-world[by_name[b]].translation).length for a,b in zip(leg,leg[1:]))
rests = []
for names, points, rots in ((simple_order,simple_points,[Quaternion()]*38),(holden_order,holden_points,holden_rots)):
    length = sum((points[names.index(a)]-points[names.index(b)]).length for a,b in zip(leg,leg[1:]))
    rests.append(dict(scale=dcl_length/length, rotations=[quat_values(q.inverted()) for q in rots], correction=[0,0,0,1]))
rots = [Quaternion((q['w'],-q['x'],-q['y'],q['z'])) for q in ponton['rotations']]
forward = Vector(tuple(ponton['forward'][key] for key in 'xyz'))
up = Vector(tuple(ponton['up'][key] for key in 'xyz'))
forward.z *= -1
up.z *= -1
correction = Quaternion(Vector((0,1,0)), atan2(forward.x,forward.z))
if (correction @ Vector((0,1,0))).dot(up) < 0:
    raise ValueError('Ponton T-pose up axis is inverted')
rests.append(dict(scale=dcl_length/(ponton['upperLeg']+ponton['lowerLeg']),
                  rotations=[quat_values(q.inverted()) for q in rots], correction=quat_values(correction)))
length = sum(Vector(voxell['joints'][voxell_order.index('Model_'+name)]['offset']).length for name in leg[1:])*.01
rests.append(dict(scale=dcl_length/length, rotations=[quat_values(Quaternion()) for _ in voxell_order],
                  correction=[0,0,0,1]))
(output/'dcl-bind.ts').write_text('export const joints = '+json.dumps(basis,separators=(',',':'))+'\n'
                                 'export const rests = '+json.dumps(rests,separators=(',',':'))+'\n')
print('Retarget bind:', len(basis), [entry['scale'] for entry in rests])

doc, binary = read_glb(voxell_source)
nodes = doc['nodes']
root = doc['scenes'][doc.get('scene', 0)]['nodes'][0]
world.clear()
parents.clear()
read_node(root, None)
source_joints = {node['name']: i for i, node in enumerate(nodes) if node['name'] in voxell_order}
for name in voxell_order:
    index = source_joints[name]
    nodes[parents[index]]['children'].remove(index)
    pos, rot, scale = world[index].decompose()
    nodes[index].update(translation=list(pos), rotation=quat_values(rot), scale=list(scale))
    doc['scenes'][doc.get('scene', 0)]['nodes'].append(index)
doc.pop('animations', None)
write_glb(output/'Voxell.glb', doc, binary)
