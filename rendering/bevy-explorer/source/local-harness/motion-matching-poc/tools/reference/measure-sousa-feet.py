"""Reconstruct DCL toe heights from the rendered player's trace and baked GLBs in Blender."""
import argparse
import csv
import hashlib
import json
import math
import sys
from functools import lru_cache
from pathlib import Path

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from prepare_arcade import Clip, quat

local = Path(__file__).resolve().parents[2] / '.local'
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--clip-dir', type=Path, help='Explicit alternate bank for an A/B comparison')
parser.add_argument('--label', default='')
parser.add_argument('--edge',type=int,default=1,help='One-based input change after movement starts')
parser.add_argument('--samples', action='store_true', help='Include per-frame source and presented foot heights in the report.')
parser.add_argument('--footwear', action='store_true', help='Reconstruct the two actual equipped shoe soles from the pinned body and footwear.')
parser.add_argument('--full', action='store_true', help='Measure the complete capture, including start, turn and release.')
parser.add_argument('--fade', choices=('control','constant','dynamic'),
                    help="Use replayed Bevy blend weights from compare-orpan-fades on this capture's original input.")
parser.add_argument('--carousel-clock', choices=('held','clocked'),
                    help='Evaluate the same delivered Carousel phase with or without autonomous Bevy clock advance.')
parser.add_argument('--actual-native', action='store_true',
                    help="Use native output from the actual worker input in this capture.")
parser.add_argument('captures', nargs='+', type=Path)
options = parser.parse_args(sys.argv[sys.argv.index('--')+1:])


@lru_cache(maxsize=6)
def source(path, expected_hash):
    if expected_hash:
        verify(path, expected_hash)
    return Clip(path)


def verify(path, digest):
    if len(digest)!=64 or any(c not in '0123456789abcdef' for c in digest):
        raise ValueError('Invalid digest in capture')
    if hashlib.sha256(path.read_bytes()).hexdigest()!=digest:
        raise ValueError('Damaged capture object: '+str(path))


def blended_pose(clips, assets, directory):
    active = []
    for state in clips:
        if state['w'] <= 0:
            continue
        digest = assets[state['clip']] if assets is not None else None
        clip = source(directory / ((digest or state['clip']) + '.glb'), digest)
        duration = next(iter(clip.tracks.values()))[0][-1]
        active.append((clip, state['t'] * duration, state['w']))

    def blend(node, kind, _time):
        values = [(clip.sample(node, kind, time), w) for clip, time, w in active]
        if len(values) == 1:
            return values[0][0]
        if kind == 'rotation':
            q = quat(values[0][0])
            weight = values[0][1]
            for v, w in values[1:]:
                weight += w
                q = q.slerp(quat(v), w / weight)
            return q.x, q.y, q.z, q.w
        return [sum(v[i]*w for v, w in values)/sum(w for _, w in values) for i in range(3)]

    return active[0][0],blend


def foot_heights(clips, joint, assets, directory):
    base,blend=blended_pose(clips,assets,directory)
    positions, _ = base.fk(0, blend)
    return [positions['Avatar_'+side+joint].y for side in ('Left','Right')]


def read_rows(path):
    return [json.loads(line) for line in path.read_text().splitlines()]

def bind_scale(name):
    if name in ('simple','classic','carousel','voxell','ponton'):
        text = (local/'dcl-retarget/dcl-bind.ts').read_text()
        index={'simple':0,'classic':1,'carousel':1,'ponton':2,'voxell':3}[name]
        return json.loads(text.split('export const rests = ')[1])[index]['scale']
    folder = 'o3de-port-data' if name == 'o3de' else 'dcl-retarget'
    text = (local/folder/(name+'-bind.ts')).read_text()
    return json.loads(text.split('export const rest = ')[1])['scale']

def native_frames(name, scenario, settle, oracle, metadata, pieces):
    if name in ('simple','classic'):
        rows = json.loads((oracle or local/'cpp-native'/name/(scenario+'.json')).read_text())['frames']
        return [(r['frame'],r['toes']) for r in rows], 60, 0
    if name == 'voxell':
        rows = json.loads((oracle or local/'voxell-parity'/scenario/'trace.json').read_text())['frames']
        def pose(row):
            take=[p for p in pieces if p['take']==row['pose_chunk']]
            return min(take[-1]['last'],take[0]['first']+max(0,row.get('sampled_time',row['pose_time']-1/60))*take[0]['rate'])
        return [(pose(r),[r[s+'_toe'][1] for s in ('left','right')]) for r in rows],60,0
    if name == 'o3de':
        clips = (metadata or json.loads((local/'o3de-port-data/meta.json').read_text()))['clips']
        with (oracle or local/'o3de-native/parity'/(scenario+'.csv')).open() as f:
            rows = [r for r in csv.DictReader(f) if int(r['tick']) >= 0]
        def frame(r):
            clip = clips[int(r['clip'])]
            return clip['first'] + min(clip['count']-1, float(r['clipTime'])*30)
        return [(frame(r), [float(r['leftZ']), float(r['rightZ'])]) for r in rows], 60, 0
    if name == 'orpan':
        rows = json.loads((oracle or local/'orpan-port'/(scenario+'.json')).read_text())
        return [(r['frame'],r['toes']) for r in rows], 60, 0
    if name in ('emm','ponton'):
        rows = json.loads((oracle or local/(name+'-parity')/scenario/'trace.json').read_text())['frames']
        return [(r['pose'],[r[side+'Toe']['y']-r['avatar']['y'] for side in ('left','right')]) for r in rows], 60, 0
    if name == 'carousel':
        rows = read_rows(oracle or local/'carousel-traces'/(scenario+'.jsonl'))
        dt = (metadata or json.loads((local/'carousel-data/meta.json').read_text()))['fixedDt']
        return [(r['frame'],[r['points'][3*j+1] for j in (5,9)],r['vx'],r['vz']) for r in rows], 1/dt, round(settle/dt)
    rows = read_rows(oracle or local/'sousa-reference'/('flat-'+scenario+'.jsonl'))
    meta = metadata or json.loads((local/'sousa-port-data/samples.json').read_text())
    lookup = {c['name']: c for c in meta['clips']}
    choices, start, selected = [], 0, -1
    for index,r in enumerate(rows):
        if r['selection_count']!=selected:
            start,selected=index,r['selection_count']
        clip=lookup[r['selected_clip'].split('/')[-1]]
        elapsed=index-start+(round(settle*60)-1 if start==0 else 0)
        seconds=min(clip['duration'],r['selected_time']+elapsed/60)
        choices.append((clip['first']+seconds*meta['rate'],
                        [r['bones_world'][s+'Toes'][1]-r['position'][1] for s in ('Left','Right')]))
    return choices,60,1

def rms_cm(errors):
    return round(math.sqrt(sum(e*e for e in errors)/len(errors))*100,3) if errors else None

def support_travel(samples):
    """Travel of the lower toe over intervals when it is moving slowly in Godot."""
    duration=native_distance=player_distance=0.0
    intervals=0
    for a,b in zip(samples,samples[1:]):
        dt=(b['nativeTick']-a['nativeTick'])/60
        if not 0<dt<=.15:
            continue
        for i in (0,1):
            if any(s['native'][i]>min(s['native'])+.02 for s in (a,b)):
                continue
            travel=math.dist(a['nativeToeXZ'][i],b['nativeToeXZ'][i])
            if travel>.35*dt:
                continue
            native_distance+=travel
            player_distance+=math.dist(a['playerToeXZ'][i],b['playerToeXZ'][i])
            duration+=dt
            intervals+=1
    return dict(intervals=intervals,supportFootSeconds=round(duration,3),
                nativeTravelCm=round(100*native_distance,2),playerTravelCm=round(100*player_distance,2),
                nativeMeanCmPerSecond=round(100*native_distance/duration,2) if duration else None,
                playerMeanCmPerSecond=round(100*player_distance/duration,2) if duration else None,
                nativeMaxToeSpeedMps=.35,nativeLowerSoleToleranceM=.02)

def measure(path):
    header,*trace=read_rows(path)
    name=path.name.split('-')[0]
    bank_name={'carousel':'classic'}.get(name,name)
    joint='Foot' if name=='o3de' else 'ToeBase'
    pin=header['extra'].get('reference_capture')
    assets=metadata=oracle=None
    if pin:
        if pin['format']!=1 or pin['mode']!=name: raise ValueError('Capture mode/version mismatch')
        store=local/'capture-banks'
        manifest_path=store/(pin['bank']+'.json')
        oracle=store/(pin['native']+'.trace')
        verify(manifest_path,pin['bank'])
        verify(oracle,pin['native'])
        bundle=json.loads(manifest_path.read_bytes())
        bank,scale,metadata=bundle['pieces'],bundle['scale'],bundle['meta']
        if name=='ponton': scale=metadata['joeLegScale']
        assets=bundle['assets'] if options.clip_dir is None else None
        directory=options.clip_dir or store
    else:
        print('[legacy/unpinned]',path.name,'uses the current local analysis bank',file=sys.stderr)
        bank=(json.loads((local/(name+'-port-data')/'player-clips.json').read_text()) if name in ('emm','o3de') else
              json.loads((local/'player-clips/manifest.json').read_text())[bank_name])
        scale=bind_scale(name)
        directory=options.clip_dir or local/'player-clips'
    native,rate,offset=native_frames(name,header['scenario'],header['extra']['settle'],oracle,metadata,bank)
    frames=[r for r in trace if r['type']=='frame']
    if options.fade:
        replay=json.loads(path.with_suffix('.fade-ab.json').read_text())['outputs']
        assert name=='orpan' and len(replay)==len(frames)
        for r,n in zip(frames,replay):
            r['extra']['anim']=n[options.fade]
    if options.carousel_clock:
        models=json.loads(path.with_suffix('.cursor-models.json').read_text())
        assert name=='carousel' and len(models)==len(frames)
        for row,model in zip(frames,models):
            row['extra']['anim']=model[options.carousel_clock]
    actual_input = options.actual_native
    actual_digest=None
    if actual_input and name in ('simple','classic','orpan','voxell'):
        actual_bytes=path.with_suffix('.actual-native.json').read_bytes()
        actual_digest=hashlib.sha256(actual_bytes).hexdigest()
        replay=json.loads(actual_bytes)
        assert len(replay)==len(frames), 'Native worker replay must cover the actual capture'
        aligned={r['i']:(n['frame'],n['toes']) for r,n in zip(frames,replay)}
    elif actual_input and name in ('sousa','emm','ponton'):
        folder=path.parent/('godot' if name=='sousa' else 'unity')/path.stem
        report=json.loads(path.with_suffix('.comparison.json').read_text())
        actual_digest=report['worker']['nativeHash']
        source=(folder/'native.jsonl' if name=='sousa' else folder/'trace.json')
        if report['worker'].get('nativeSource')=='pinned fixture':
            source=oracle
        verify(source,actual_digest)
        native,_,_=native_frames(name,header['scenario'],header['extra']['settle'],source,metadata,bank)
        ticks=json.loads((folder/'player-native-ticks.json').read_text())
        assert len(ticks)==len(frames), 'Native replay must cover every rendered frame'
        aligned={row['i']:native[tick][:2] for row,tick in zip(frames,ticks)}
    elif actual_input and name=='carousel':
        folder=path.parent/'unity'/header['scenario']
        native_bytes=(folder/(header['scenario']+'.jsonl')).read_bytes()
        actual_digest=hashlib.sha256(native_bytes).hexdigest()
        rows=[json.loads(line) for line in native_bytes.splitlines()]
        ticks=json.loads((folder/'player-native-ticks.json').read_text())
        assert len(frames)==len(ticks),'Native Unity replay must cover every player frame'
        aligned={r['i']:(rows[t]['frame'],[rows[t]['points'][j*3+1] for j in (5,9)]) for r,t in zip(frames,ticks)}
    elif actual_input and name=='o3de':
        folder=path.parent/'game-launcher'/header['scenario']
        actual_csv=folder/(header['scenario']+'.csv')
        actual_digest=hashlib.sha256(actual_csv.read_bytes()).hexdigest()
        ticks=json.loads((folder/'player-native-ticks.json').read_text())
        assert len(ticks)==len(frames),'Native launcher must cover every player frame'
        with actual_csv.open() as stream:
            by_tick={int(n['tick']):n for n in csv.DictReader(stream)}
        clips=(metadata or json.loads((local/'o3de-port-data/meta.json').read_text()))['clips']
        aligned={}
        for row,tick in zip(frames,ticks):
            n=by_tick[tick]
            c=clips[int(n['clip'])]
            frame=c['first']+min(c['count']-1,float(n['clipTime'])*30)
            aligned[row['i']]=(frame,[float(n['leftZ']),float(n['rightZ'])])
    elif actual_input:
        raise ValueError('No actual scene input oracle for '+name)
    def controls(row):
        return tuple(row['in'].get(key) for key in ('fwd','right','walk','sprint'))
    moving=next(i for i,r in enumerate(frames) if r['in']['fwd'] or r['in']['right'])
    if header['scenario']=='circle-camera':
        edge=next(r['t'] for r in frames if r['yaw_camera']>1)
    elif header['scenario']=='voxell-running-turns':
        edge=next(r['t'] for r in frames if r['in']['right']<0)
    else:
        edges=[r['t'] for i,r in enumerate(frames) if i>moving and controls(r)!=controls(frames[i-1])]
        if not 1<=options.edge<=len(edges): raise ValueError('Input change outside the captured sequence')
        edge=edges[options.edge-1]
    window_end=2.5 if header['scenario']=='circle-camera' else .9
    window=frames if options.full else [r for r in frames if edge-.15<=r['t']<=edge+window_end]
    errors={k:[] for k in ['renderedMinusSource','idealMinusSource','renderedMinusIdeal','dominantMinusIdeal','renderedMinusDominant']}
    supports=[]; presented_air=source_air=stock=missing=blended=adjusted=0
    categories={}
    samples=[]
    sole_samples=[]
    shoes=native_soles=None
    if options.footwear:
        from wearable_soles import EquippedShoes
        shoes=EquippedShoes(path, local/'capture-banks')
        if name=='sousa' and actual_input:
            native_soles=json.loads((folder/'pixels/shoe-soles.json').read_text())['frames']
            native_pose=read_rows(source)
    previous=-1
    for row in window:
        index=min(len(native)-1,round(row['t']*rate)+offset)
        if name=='carousel' and not actual_input:
            index=min(len(native)-1,math.floor(row['t']*rate+.0001)+offset)
            requested=row['extra']['vel_requested']
            velocity_error=lambda k:(requested[0]-native[k][2])**2+(requested[2]-native[k][3])**2
            best=max(index,previous)
            for k in [index-1,index+1]:
                if max(0,previous)<=k<len(native) and velocity_error(k)+1e-12<velocity_error(best):
                    best=k
            adjusted+=best!=index;previous=best;index=best
        frame,heights=aligned[row['i']] if actual_input else native[index][:2]
        target=[v*scale for v in heights]
        clips=[c for c in row['extra']['anim'] if c['w']>0]
        if not clips:
            missing+=1;continue
        if any(not c['clip'].startswith('mm_'+bank_name+'_') for c in clips):
            stock+=1;continue
        piece=next((p for p in bank if p['first']<=frame<=p['last']+.001),None)
        if piece is None:raise ValueError((name,header['scenario'],frame))
        phase=max(0,min(1,(frame-piece['first'])/(piece['last']-piece['first'])))
        ideal=foot_heights([dict(clip=piece['key'],w=1,t=phase)],joint,assets,directory)
        actual=foot_heights(clips,joint,assets,directory)
        if shoes:
            _,sample_pose=blended_pose(clips,assets,directory)
            heights,local_toes=shoes.sample(sample_pose)
            soles=[height+row['pos'][1] for height in heights]
            item=dict(t=row['t'],presented=soles)
            if native_soles is not None:
                native_tick=ticks[row['i']]
                item['nativeTick']=native_tick
                item['native']=native_soles[native_tick]['sole']
                src=native_pose[native_tick]['bones_world']
                item['nativeToeXZ']=[[-src[side+'Toes'][0],src[side+'Toes'][2]] for side in ('Left','Right')]
                # Explorer draws the player model with a half-turn and reflects
                # world Z in SDK coordinates. yaw_avatar is clockwise from SDK +Z.
                yaw=math.radians(row['yaw_avatar'])
                c,s=math.cos(yaw),math.sin(yaw)
                x,_,z=row['pos']
                item['playerToeXZ']=[[x-c*p.x+s*p.z,z+s*p.x+c*p.z] for p in local_toes]
            sole_samples.append(item)
        main=max(clips,key=lambda c:c['w'])
        dominant=foot_heights([main],joint,assets,directory)
        request_key=Path(row['extra'].get('anim_state',{}).get('src','')).stem
        keys=(piece['key'],piece.get('alternate'))
        category=('requested_other_piece' if request_key not in keys else
                  'requested_correct_playing_other' if main['clip'] not in keys else
                  'correct_piece_blending' if sum(c['w']>.01 for c in clips)>1 else 'correct_piece_single')
        group=categories.setdefault(category,[])
        group.extend(a-b for a,b in zip(actual,ideal))
        if options.samples:
            samples.append(dict(t=row['t'],sourceFrame=frame,source=target,presented=actual,ideal=ideal,
                                active=clips,requested=request_key))
        for label,a,b in [('renderedMinusSource',actual,target),('idealMinusSource',ideal,target),
                          ('renderedMinusIdeal',actual,ideal),('dominantMinusIdeal',dominant,ideal),
                          ('renderedMinusDominant',actual,dominant)]:
            errors[label].extend(x-y for x,y in zip(a,b))
        if abs(target[1]-target[0])>.02:supports.append((target[1]-target[0])*(actual[1]-actual[0])>0)
        blended+=sum(c['w']>.01 for c in clips)>1
        source_air+=min(target)>.05
        presented_air+=min(actual)>.05
    assert errors['renderedMinusSource'],'No comparable samples in turn window'
    sole_metrics={}
    if native_soles is not None and sole_samples:
        sole_error=[min(s['presented'])-min(s['native']) for s in sole_samples]
        sole_metrics=dict(lowerSoleRmsCm=rms_cm(sole_error),
                          bothSolesRmsCm=rms_cm([a-b for s in sole_samples for a,b in zip(s['presented'],s['native'])]),
                          slowSupportTravel=support_travel(sole_samples),
                          lowerSoleBiasCm=round(100*sum(sole_error)/len(sole_error),3))
    return dict(scenario=header['scenario'],source=name,dt=header['extra']['dt_mode'],capture=str(path),nativeHz=rate,
                legLengthScale=scale,scope='DCL '+joint+' FK reconstructed from player clip phase and weights',
                nativeInput='captured scene worker' if actual_input else 'nominal scenario',nativeActualSha256=actual_digest,
                fadeReplay=options.fade,carouselClockModel=options.carousel_clock,
                bank=str(directory),captureBank=pin['bank'] if pin else 'legacy/unpinned',
                clipOverride=str(options.clip_dir) if options.clip_dir else None,
                nativeRig='23-joint mocap skeleton' if name=='carousel' else 'upstream motion skeleton',
                **({'soles':dict(body=shoes.pin['body'],shoes=shoes.pin['shoes'],samples=sole_samples,**sole_metrics,
                    scope='Shoe mesh skinned to the equipped body at the recorded clip phases and blend weights, before engine post-processing; flat track y=0')} if shoes else {}),
                **({'samples':samples} if options.samples else {}),
                edgeSeconds=edge,windowSeconds=([frames[0]['t']-edge,frames[-1]['t']-edge] if options.full else [-.15,window_end]),frames=len(window),used=len(errors['renderedMinusSource'])//2,
                stock=stock,missing=missing,blended=blended,nativeClockAdjustedFrames=adjusted,
                rmsCm={k:rms_cm(v) for k,v in errors.items()},maxCm=round(100*max(map(abs,errors['renderedMinusSource'])),3),
                cursorGroups={k:dict(frames=len(v)//2,renderedMinusIdealRmsCm=rms_cm(v)) for k,v in categories.items()},
                matchingSupport=sum(supports),distinctSupport=len(supports),
                bothToesAbove5cm=dict(native=source_air,player=presented_air) if joint=='ToeBase' else None)

output=local/'feet-parity'
output.mkdir(exist_ok=True)
for path in options.captures:
    result=measure(path)
    label='-'+options.label if options.label else ''
    (output/(path.parent.name+'-'+path.stem+label+'.json')).write_text(json.dumps(result,indent=2))
    print(json.dumps(result))
