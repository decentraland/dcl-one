"""Bake the native search databases onto DCL bones. Run in Blender (mathutils + numpy)."""
import json
import math
import struct
import sys
from pathlib import Path
from types import SimpleNamespace

import numpy as np
from mathutils import Quaternion, Vector

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import bake
from wearable_soles import rest_toe_clearance

local = globals().get('ASSET_ROOT', bake.PROJECT / '.local')
output = local / 'player-clips'
output.mkdir(exist_ok=True)
bind, rests = [json.loads(line.split(' = ',1)[1]) for line in
               (local/'dcl-retarget/dcl-bind.ts').read_text().splitlines()]
names = [b['name'] for b in bind]
up = Vector((0,1,0))
torso_joints = [names.index('Avatar_'+name) for name in ('Hips','Spine','LeftArm','RightArm')]


def quat(v):
    return Quaternion((v[3],v[0],v[1],v[2])).normalized()


def aim_torso(positions, rotations, local_q, source_axis):
    # Match the source shoulder line while keeping the hip and the spine pivot.
    # The shoulder midpoint must stay one upper-body radius from that pivot.
    hip, spine, left, right = torso_joints
    if source_axis.length_squared < 1e-8:
        return
    direction = source_axis.normalized()
    pivot = positions[spine] - positions[hip]
    upper = (positions[left] + positions[right]) * .5 - positions[spine]
    projection = pivot.dot(direction)
    reach = projection**2 + upper.length_squared - pivot.length_squared
    if reach <= 0:
        return
    target = direction * (projection + math.sqrt(reach)) - pivot
    correction = upper.rotation_difference(target)
    local_q[spine+1] = (rotations[hip].inverted() @ correction @ rotations[spine]).normalized()


def simple():
    data = (local/'simple-port-build/simple.db').read_bytes()
    _, frames, bones, _ = struct.unpack_from('<4i',data)
    floor = struct.unpack_from('<d',data,24)[0]
    skeleton = [struct.unpack_from('<i3d',data,356+28*i) for i in range(bones)]
    offset = 356+28*bones
    ids = np.frombuffer(data,'<i4',frames,offset)
    offset += frames*(4+1+27*4+3*8)
    hips = np.frombuffer(data,'<f8',frames*3,offset).reshape(-1,3).copy()
    hips[:,1] -= floor
    rotations = np.frombuffer(data,'<f8',offset=offset+frames*24).reshape(frames,bones,4)
    offsets = np.array([row[1:] for row in skeleton])
    starts = [0,*list(np.flatnonzero(np.diff(ids))+1),frames]
    for a,b in zip(starts,starts[1:]):
        xyz = np.broadcast_to(offsets,(b-a,bones,3)).copy()
        xyz[:,0] = hips[a:b]
        yield int(a),60,[row[0] for row in skeleton],xyz,rotations[a:b]


def holden():
    with (local/'holden-upstream/resources/database.bin').open('rb') as f:
        def table(width):
            rows,cols=struct.unpack('<2i',f.read(8))
            return np.fromfile(f,'<f4',rows*cols*width).reshape(rows,cols,width)
        def ints():
            n,=struct.unpack('<i',f.read(4))
            return np.fromfile(f,'<i4',n)
        xyz=table(3)
        table(3)
        rotations=table(4)[:,:,[1,2,3,0]].copy()
        table(3)
        parents,starts,ends=ints(),ints(),ints()
    # The character's simulation root (bone 0) already drives the capsule.
    xyz[:,0]=0
    rotations[:,0]=[0,0,0,1]
    for a,b in zip(starts,ends):
        yield int(a),60,parents,xyz[a:b],rotations[a:b]


def ponton():
    folder=local/'ponton-port-data'
    with (folder/'JLData.mmskeleton').open('rb') as f:
        n,=struct.unpack('<I',f.read(4))
        parents,offsets=[],[]
        for _ in range(n):
            length=f.read(1)[0]
            assert length<128
            f.read(length)
            _,parent,*offset,_type=struct.unpack('<II3fI',f.read(24))
            parents.append(parent)
            offsets.append(offset)
    parents[0]=-1
    raw=(folder/'JLData.mmpose').read_bytes()
    clips,_,_,dt,frames,bones,_=struct.unpack_from('<IIIfIII',raw)
    assert clips==1 and bones==n
    rows=np.frombuffer(raw,'<f4',count=frames*(bones*13+2),offset=28).reshape(frames,bones*13+2)
    xyz=np.broadcast_to(offsets,(frames,bones,3)).copy()
    xyz[:,0]=0
    xyz[:,1]=rows[:,3:6]
    rotations=rows[:,3*n:7*n].reshape(frames,n,4).copy()
    rotations[:,0]=[0,0,0,1]
    yield 0,round(1/dt),parents,xyz,rotations


def voxell():
    data=json.loads((local/'voxell-upstream/assets/motion_data/motion_data.json').read_text())
    joints,poses=data['joints'],data['pose_data']
    parents=[-1 if j['parent_index'] is None else j['parent_index'] for j in joints]
    rows=np.array(poses['poses'])
    for a,b in zip(poses['offsets'],poses['offsets'][1:]):
        xyz=np.broadcast_to([j['offset'] for j in joints],(b-a,len(joints),3)).copy()
        rotations=np.zeros((b-a,len(joints),4))
        for i,j in enumerate(joints):
            axes=np.zeros((b-a,3))
            for channel in j['pose_refs']:
                field=channel['data_type']
                k='XYZ'.index(field[-1])
                if field.startswith('Position'):
                    xyz[:,i,k]=rows[a:b,channel['pose_index']]
                else:
                    axes[:,k]=np.deg2rad(rows[a:b,channel['pose_index']])*.5
            sx,sy,sz=np.sin(axes).T
            cx,cy,cz=np.cos(axes).T
            rotations[:,i]=np.stack([sx*cy*cz+cx*sy*sz,cx*sy*cz-sx*cy*sz,
                cx*cy*sz+sx*sy*cz,cx*cy*cz-sx*sy*sz],axis=1)
        xyz*=.01
        xyz[:,0,0]=.00190145
        xyz[:,0,2]=.01825246
        yield a,1/poses['interval_time'],parents,xyz,rotations


def sousa_rig():
    folder = local/'sousa-port-data'
    data = json.loads((folder/'samples.json').read_text())
    rig = data['rig']
    rename = {'UpLeg':'UpperLeg', 'Leg':'LowerLeg', 'ToeBase':'Toes', 'Arm':'UpperArm', 'ForeArm':'LowerArm'}
    joint_names = [joint['name'] for joint in rig]
    source = []
    for name in names:
        bone = name.removeprefix('Avatar_')
        bone = {'Spine1':'Chest','Spine2':'UpperChest'}.get(bone,bone)
        for side in ('Left', 'Right'):
            if bone.startswith(side):
                limb = bone.removeprefix(side)
                bone = side+rename.get(limb,limb)
                break
        source.append(joint_names.index(bone))
    world = []
    for joint in rig:
        rotation = quat(joint['rest'][3:])
        world.append(rotation if joint['parent'] < 0 else world[joint['parent']] @ rotation)
    leg = ['LeftUpperLeg','LeftLowerLeg','LeftFoot']
    source_length = sum(Vector(rig[joint_names.index(bone)]['rest'][:3]).length for bone in leg[1:])
    target_length = sum(Vector(bind[names.index('Avatar_'+bone)]['offset']).length for bone in ('LeftLeg','LeftFoot'))
    inverse = [q.inverted() for q in world]
    rest = dict(scale=target_length/source_length, rotations=[[q.x,q.y,q.z,q.w] for q in inverse], correction=[0,0,0,1])
    # Align the surface of the shoe. ToeBase lies deeper inside the source
    # footwear than in the neutral DCL foot. This constant preserves the mocap.
    source_sole = rest_toe_clearance(local/'sousa-skin/original.glb','Shoes',('LeftToes','RightToes'))
    target_sole = rest_toe_clearance(local/'dcl-retarget-look/body_shape/BaseMale.glb','ShapeB_Feet_BaseMesh',
                                     ('Avatar_LeftToeBase','Avatar_RightToeBase'))
    rest['soleShift'] = target_sole-source_sole
    (local/'dcl-retarget/sousa-bind.ts').write_text('export const source = '+json.dumps(source)+'\n'
        +'export const rest = '+json.dumps(rest,separators=(',',':'))+'\n')
    dtype = np.dtype([('position','<f4',(2,3)),('rotation','<i2',(len(rig),4))])
    samples = np.memmap(folder/'samples.bin', dtype=dtype, mode='r', shape=(data['frames'],))
    parents = [joint['parent'] for joint in rig]
    def takes():
        for clip in data['clips']:
            a = clip['first']
            take = samples[a:a+clip['count']]
            xyz = np.broadcast_to([joint['rest'][:3] for joint in rig],(len(take),len(rig),3)).copy()
            xyz[:,1] = take['position'][:,1]
            rotation = take['rotation'].astype(np.float32)/32767
            rotation[:,0] = [0,0,0,1]
            yield a,data['rate'],parents,xyz,rotation
    return source,rest,takes


def rig_and_sampler(kind, source=None, rest=None):
    if rest is None:
        rest=rests[kind]
    if source is None:
        source=[b['source'][kind] for b in bind]
    raw=(local/'dcl-retarget-look/DressedBaseMale.glb').read_bytes()
    gltf=json.loads(raw[20:20+struct.unpack_from('<I',raw,12)[0]])
    template={n['name']:n for n in gltf['nodes']}
    nodes=[]
    for name in ['Armature',*names]:
        nodes.append({k:v for k,v in template[name].items() if k in ('name','scale','translation','rotation')})
    for i,b in enumerate(bind):
        nodes[b['parent']+1].setdefault('children',[]).append(i+1)
    rig=SimpleNamespace(nodes=nodes,names={n.removeprefix('Avatar_'):i+1 for i,n in enumerate(names)})
    arm=quat(nodes[0]['rotation'])
    origin=Vector(nodes[0].get('translation',[0,0,0]))
    arm_scale=nodes[0]['scale'][0]
    aligns=[quat(rest['rotations'][j]) @ quat(rest['correction']) @ quat(b['rotation']) for b,j in zip(bind,source)]
    offsets=[Vector(b['offset']) for b in bind]
    children={a:b for a,b in [('UpLeg','Leg'),('Leg','Foot'),('Foot','ToeBase'),('Shoulder','Arm'),('Arm','ForeArm'),('ForeArm','Hand')]}
    aim={names.index('Avatar_'+side+a):names.index('Avatar_'+side+b)
         for side in ('Left','Right') for a,b in children.items()}
    toes=[names.index('Avatar_'+s+'ToeBase') for s in ('Left','Right')]
    if kind==2:
        joe = json.loads((local/'ponton-port-data/joe-bind.ts').read_text().splitlines()[0].removeprefix('export default '))
        by_name = {b['name'].split(':')[-1]: i for i,b in enumerate(joe)}
        joe_shoulders = [by_name[name] for name in ('LeftArm','RightArm')]

        def joe_axis(world):
            # Joe's native humanoid bind defines the reference silhouette.
            world_positions = []
            world_rotations = []
            for bone in joe[:max(joe_shoulders)+1]:
                parent = bone['parent']
                offset = Vector(bone['offset'])
                world_positions.append(world_positions[parent]+world_rotations[parent] @ offset if parent>=0 else Vector())
                world_rotations.append(world[bone['source']] @ quat(bone['align']))
            axis = sum((world_positions[i] for i in joe_shoulders),Vector())*.5-world_positions[by_name['Hips']]
            return Vector((-axis.x,axis.y,axis.z))
    def sample(parents,xyz,rotation,*,include_toes=False):
        points,world=[],[]
        for i,p in enumerate(parents):
            q=quat(rotation[i])
            pos=Vector(xyz[i])
            if p>=0:
                pos=points[p]+world[p] @ pos
                q=world[p] @ q
            points.append(pos)
            world.append(q)
        return sample_world(points,world,include_toes=include_toes)

    def sample_world(points,world,*,include_toes=False):
        source_axis = joe_axis(world) if kind==2 else None
        if kind==3:
            forward=world[0] @ Vector((0,0,1))
            undo=Quaternion(up,-math.atan2(forward.x,forward.z))
            hip=points[0]
            points=[undo @ (v-hip)+hip for v in points]
            world=[undo @ q for q in world]
        if kind==2:
            # Unity reflects Z in the lab. Cancel the player's native model half-turn.
            points=[Vector((-v.x,v.y,v.z)) for v in points]
            world=[Quaternion(up,math.pi) @ Quaternion((q.w,-q.x,-q.y,q.z)) for q in world]
        positions,rotations,local_q=[],[],[arm]
        for i,b in enumerate(bind):
            j=source[i]
            q=world[j] @ aligns[i]
            if i in aim:
                child=aim[i]
                desired=points[source[child]]-points[j]
                if desired.length_squared>1e-9:
                    q=(q @ offsets[child]).rotation_difference(desired) @ q
            p=b['parent']
            if p<0:
                pos=points[j]*rest['scale']
                pos.y=b['position'][1]
            else:
                pos=positions[p]+rotations[p] @ offsets[i]
            positions.append(pos)
            rotations.append(q)
            local_q.append(((arm if p<0 else rotations[p]).inverted() @ q).normalized())
        if kind in (0,3,7,8,10):
            hip, _, left, right = torso_joints
            source_axis = (points[source[left]] + points[source[right]])*.5 - points[source[hip]]
        if source_axis is not None:
            aim_torso(positions, rotations, local_q, source_axis)
        # Sousa's support shoe has an authored clearance above the playfield.
        # Keep that height in world metres when changing the length of the legs.
        floor_scale = 1 if 'soleShift' in rest else rest['scale']
        floor=max(-.014,min(points[source[i]].y for i in toes)*floor_scale)
        hip=positions[0].copy()
        hip.y+=floor-min(positions[i].y for i in toes)+rest.get('soleShift',0)
        pose=local_q, arm.inverted() @ (hip-origin)/arm_scale
        if include_toes:
            return pose, [points[source[i]].y*rest['scale'] for i in toes]
        return pose
    sample.world = sample_world
    return rig,sample


def main():
    manifest_path = output/'manifest.json'
    selected = {name for name in ('simple','classic','ponton','voxell','sousa','orpan') if '--'+name in sys.argv}
    partial = bool(selected)
    manifest = json.loads(manifest_path.read_text()) if partial else {}
    readers = [(name,rig_and_sampler(kind),reader) for kind,(name,reader) in
        enumerate([('simple',simple),('classic',holden),('ponton',ponton),('voxell',voxell)])
        if not partial or name in selected]
    if (not partial or 'sousa' in selected) and (local/'sousa-port-data/samples.json').exists():
        source,rest,reader = sousa_rig()
        readers.append(('sousa',rig_and_sampler(4,source,rest),reader))
    if (not partial or 'orpan' in selected) and (local/'orpan-port/meta.json').exists():
        meta = json.loads((local/'orpan-port/meta.json').read_text())
        skeleton = meta['SYN']
        source = [skeleton['names'].index(n.removeprefix('Avatar_').replace('ToeBase','Toe')) for n in names]
        leg_length = sum(Vector(bind[names.index('Avatar_Left'+bone)]['offset']).length for bone in ('Leg','Foot'))
        reference = [Vector(v) for v in skeleton['rest']]
        source_length = sum((reference[i]-reference[skeleton['parent'][i]]).length for i in (15,16))
        rest = dict(scale=leg_length/source_length, rotations=[[0,0,0,1]]*len(reference),correction=[0,0,0,1])
        (local/'dcl-retarget/orpan-bind.ts').write_text('export const source = '+json.dumps(source)+'\n'
            +'export const rest = '+json.dumps(rest,separators=(',',':'))+'\n')
        def orpan():
            fields = {name:(offset,count) for name,offset,count,_ in meta['arrays']}
            def field(name,dtype):
                offset,count = fields[name]
                return np.memmap(local/'orpan-port/database.bin',dtype=dtype,mode='r',offset=offset,shape=(count,))
            n = len(reference)
            positions,rotations = field('P','<f4').reshape(-1,n,3),field('Q','<f4').reshape(-1,n,4)
            ids = field('ci','<i4')
            for take in np.unique(ids):
                frames = np.flatnonzero(ids==take)
                base,end = int(frames[0]),int(frames[-1])+1
                yield base,meta['source']['fps'],None,positions[base:end],rotations[base:end]
        rig,sampler = rig_and_sampler(5,source,rest)
        def orpan_sample(parents,xyz,rotation):
            left,right = xyz[14],xyz[18]
            yaw = math.atan2(float(right[2]-left[2]),float(left[0]-right[0]))
            undo = Quaternion(up,-yaw)
            origin = Vector((xyz[0,0],0,xyz[0,2]))
            return sampler.world([undo @ (Vector(p)-origin) for p in xyz],[undo @ quat(q) for q in rotation])
        readers.append(('orpan',(rig,orpan_sample),orpan))
    for name,(rig,sample),reader in readers:
        clips=[]
        for take,(base,rate,parents,xyz,rotations) in enumerate(reader()):
            # Cap decoded GLB size; share boundary keys for continuous playback across pieces.
            for start in range(0,len(xyz)-1,1200):
                end=min(len(xyz)-1,start+1200)
                stride=2 if rate>=55 and (end-start)%2==0 else 1
                poses=[sample(parents,xyz[i],rotations[i]) for i in range(start,end+1,stride)]
                key=f'mm_{name}_{take}_{start}'
                bake.export_clip(rig,key,poses,rate=rate/stride,destination=output,
                    credit='Local reference study: '+name+' native motion database')
                clips.append(dict(key=key,take=take,first=base+start,last=base+end,rate=rate))
        manifest[name]=clips
        print(name,len(clips),flush=True)
    manifest_path.write_text(json.dumps(manifest,separators=(',',':')))


if __name__ == '__main__':
    main()
