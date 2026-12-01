"""Skin an equipped shoe onto the captured DCL body with its original inverse bind matrices."""
import hashlib
import json
import struct
import numpy as np
from mathutils import Matrix, Quaternion, Vector


def glb(directory, asset):
    digest = asset['sha256']
    if len(digest) != 64 or any(c not in '0123456789abcdef' for c in digest):
        raise ValueError('Invalid asset hash')
    raw = (directory / (digest+'.glb')).read_bytes()
    if hashlib.sha256(raw).hexdigest() != digest:
        raise ValueError('Damaged pinned wearable')
    return parse_glb(raw)


def parse_glb(raw):
    size, = struct.unpack_from('<I', raw, 12)
    return json.loads(raw[20:20+size]), raw[28+size:]


def values(doc, raw, index):
    a = doc['accessors'][index]
    view = doc['bufferViews'][a['bufferView']]
    dtype = np.dtype({5121:'u1', 5123:'<u2', 5125:'<u4', 5126:'<f4'}[a['componentType']])
    width = dict(VEC3=3, VEC4=4, MAT4=16)[a['type']]
    data = np.ndarray((a['count'],width), dtype, raw, view.get('byteOffset',0)+a.get('byteOffset',0),
                      strides=(view.get('byteStride',width*dtype.itemsize),dtype.itemsize))
    return data / np.iinfo(dtype).max if a.get('normalized') else data


def rest_toe_clearance(path, mesh_name, toe_names):
    """Vertical height of the toe joint above the unposed mesh's sole, in metres."""
    doc, raw = parse_glb(path.read_bytes())
    heights, toes = [], []

    def visit(i, parent):
        node=doc['nodes'][i]
        if 'matrix' in node:
            local=Matrix(np.array(node['matrix']).reshape(4,4).T)
        else:
            x,y,z,w=node.get('rotation',(0,0,0,1))
            local=Matrix.LocRotScale(Vector(node.get('translation',(0,0,0))),Quaternion((w,x,y,z)),
                                     Vector(node.get('scale',(1,1,1))))
        transform=parent @ local
        if node.get('name') in toe_names:
            toes.append(transform.translation.y)
        if node.get('name')==mesh_name:
            for primitive in doc['meshes'][node['mesh']]['primitives']:
                vertices=values(doc,raw,primitive['attributes']['POSITION'])
                heights.append(float((vertices @ np.array(transform[1][:3])).min()+transform[1][3]))
        for child in node.get('children',[]):
            visit(child,transform)

    for root in doc['scenes'][doc.get('scene',0)]['nodes']:
        visit(root,Matrix.Identity(4))
    assert heights and len(toes)==2, f'Missing soles or toes in {path.name}'
    return min(toes)-min(heights)


class EquippedShoes:
    def __init__(self, capture, directory):
        self.pin = json.loads(capture.with_suffix('.footwear.json').read_text())
        body, _ = glb(directory,self.pin['body'])
        doc, raw = glb(directory,self.pin['shoes'])
        self.body = body['nodes']
        self.root = next(i for i,n in enumerate(self.body) if n.get('name','').lower()=='armature')
        self.weights = []
        self.names = set()
        for node in doc['nodes']:
            if 'skin' not in node or 'mesh' not in node:
                continue
            skin = doc['skins'][node['skin']]
            names = [doc['nodes'][j]['name'] for j in skin['joints']]
            inverse = values(doc, raw, skin['inverseBindMatrices']).reshape(-1,4,4).transpose(0,2,1)
            for primitive in doc['meshes'][node['mesh']]['primitives']:
                attr = primitive['attributes']
                if 'WEIGHTS_1' in attr:
                    raise ValueError('More than four influences per vertex')
                points = values(doc,raw,attr['POSITION'])
                points = np.column_stack((points,np.ones(len(points))))
                joints = values(doc,raw,attr['JOINTS_0'])
                weights = values(doc,raw,attr['WEIGHTS_0'])
                if np.min(weights.sum(axis=1))<=0:
                    raise ValueError('Shoe vertices have no skin weights')
                weights = weights / weights.sum(axis=1,keepdims=True)
                dominant = [names[j] for j in joints[np.arange(len(points)),weights.argmax(axis=1)]]
                if any('Left' not in n and 'Right' not in n for n in dominant):
                    raise ValueError('Ambiguous footwear side')
                parts = []
                for j in np.unique(joints[weights>0]):
                    rows, lanes = np.where((joints==j) & (weights>0))
                    offsets = (points[rows] @ inverse[j].T) * weights[rows,lanes,None]
                    parts.append((names[j],rows,offsets))
                    self.names.add(names[j])
                self.weights.append((np.array(['Right' in n for n in dominant]),parts))
        assert self.weights, 'Missing skinned shoe mesh'
        self.toe_names = ['Avatar_'+side+'ToeBase' for side in ('Left','Right')]
        self.bones = {}

        def mark(i):
            n = self.body[i]
            children = [child for child in n.get('children',[]) if mark(child)]
            if children or n['name'] in self.names or n['name'] in self.toe_names:
                self.bones[i] = children
                return True
            return False

        assert mark(self.root) and self.names <= {self.body[i]['name'] for i in self.bones}

    def sample(self, sample):
        vertical = {}
        toes = {}

        def visit(i, parent):
            n = self.body[i]
            x,y,z,w = sample(n,'rotation',0)
            transform = parent @ Matrix.LocRotScale(Vector(sample(n,'translation',0)),
                Quaternion((w,x,y,z)).normalized(),Vector(sample(n,'scale',0)))
            if n['name'] in self.names:
                vertical[n['name']] = np.array(transform[1])
            if n['name'] in self.toe_names:
                toes[n['name']] = transform.translation
            for child in self.bones[i]:
                visit(child,transform)

        visit(self.root,Matrix.Identity(4))
        soles = [float('inf'),float('inf')]
        for right,parts in self.weights:
            ys = np.zeros(len(right))
            for name,rows,offsets in parts:
                np.add.at(ys,rows,offsets @ vertical[name])
            for side in (0,1):
                mask = right==side
                if mask.any():
                    soles[side] = min(soles[side],float(ys[mask].min()))
        assert np.isfinite(soles).all()
        return soles,[toes[name] for name in self.toe_names]
