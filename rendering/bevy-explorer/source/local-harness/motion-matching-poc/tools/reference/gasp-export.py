"""Export local GASP locomotion samples from a Fab project to an ignored directory."""

from array import array
import json
import math
import os
from pathlib import Path

import unreal


MESH = '/Game/Characters/UEFN_Mannequin/Meshes/SKM_UEFN_Mannequin'
ANIMATIONS = '/Game/Characters/UEFN_Mannequin/Animations'
RATE = 60
PLANAR_FOLDERS = ('Idle', 'Walk', 'Run', 'Sprint')


def transform_values(t):
    p, q = t.translation, t.rotation
    return (p.x, p.y, p.z, q.x, q.y, q.z, q.w)


def describe_blend_space(asset):
    rows = []
    for sample in asset.get_editor_property('sample_data'):
        animation = sample.get_editor_property('animation')
        value = sample.get_editor_property('sample_value')
        rows.append({'path': animation.get_path_name(), 'position': [value.x, value.y, value.z],
                     'rate': sample.get_editor_property('rate_scale'), 'mirror': sample.get_editor_property('mirror'),
                     'singleFrame': sample.get_editor_property('frame_index_to_sample')
                     if sample.get_editor_property('use_single_frame_for_blending') else None})
    if not rows:
        raise ValueError(f'No sample clips in {asset.get_path_name()}')
    return {'path': asset.get_path_name(), 'samples': rows,
            'targetWeightSpeed': asset.get_editor_property('target_weight_interpolation_speed_per_sec')}


def sample_runtime(asset, times, options, bones):
    available = None
    bone_names = [unreal.Name(name) for name in bones]
    for time in times:
        frame = asset.get_anim_pose_at_time(time, options)
        if available is None:
            available = {str(name) for name in frame.get_bone_names()}
            if not all(name in available for name in bones):
                raise ValueError(f'Incomplete runtime skeleton in {asset.get_name()}')
        yield (frame.get_bone_pose(name) for name in bone_names)


def describe_timing(asset, curve_options=None, curve_hz=0):
    library = unreal.AnimationLibrary
    curves = {}
    curve_type = unreal.RawCurveTrackTypes.RCT_FLOAT
    names = {str(name).casefold(): name for name in library.get_animation_curve_names(asset, curve_type)}
    for normalized, curve in names.items():
        authored = normalized in ('phase', 'mindynamicplayrate', 'maxdynamicplayrate', 'steeringtargettime')
        procedural = curve_hz and normalized in ('contact_l', 'contact_r', 'disable_additiveleans')
        if authored or procedural or normalized.startswith(('enable_', 'movedata_')):
            if curve_hz:
                curves[normalized] = []
            else:
                times, values = library.get_float_keys(asset, curve)
                curves[normalized] = [[time, value] for time, value in zip(times, values)]
    if curve_hz and curves:
        duration = asset.get_play_length()
        for tick in range(math.ceil(duration * curve_hz - 1e-5) + 1):
            time = min(tick / curve_hz, duration)
            pose = asset.get_anim_pose_at_time(time, curve_options)
            for name, keys in curves.items():
                keys.append([time, pose.get_curve_weight(names[name])])
    notifies = []
    for event in library.get_animation_notify_events(asset):
        name = str(event.get_editor_property('notify_name'))
        item = {'name': name, 'time': library.get_anim_notify_event_trigger_time(event),
                'duration': library.get_anim_notify_event_duration(event)}
        if name == 'BP_NotifyState_EarlyTransition_C':
            state = event.get_editor_property('notify_state_class')
            for key in ('condition', 'destination'):
                for field in (f'Transition{key.title()}', f'transition_{key}', key.title()):
                    try:
                        item[key] = str(state.get_editor_property(field)).split(':', 1)[0].split('.')[-1]
                        break
                    except Exception:
                        continue
                if key not in item:
                    item['unresolvedEarlyTransition'] = True
            try:
                item['gait'] = str(state.get_editor_property('Gait')).split(':', 1)[0].split('.')[-1]
            except Exception:
                item['unresolvedEarlyTransition'] = True
        notifies.append(item)
    timing = {'phaseCurve': curves.get('phase', []), 'curves': curves, 'notifies': notifies}
    if curve_hz:
        timing.update(loop=asset.get_editor_property('loop'), curveSampleHz=curve_hz)
    return timing


def main():
    destination = Path(os.environ['GASP_EXPORT_OUT'])
    request = json.loads(Path(os.environ['GASP_EXPORT_REQUEST']).read_text(encoding='utf-8'))
    if not destination.is_absolute() or not request:
        raise ValueError('Pass the local export directory and a nonempty sequence request')
    destination.mkdir(parents=True, exist_ok=True)

    if isinstance(request, dict) and request.get('timingForClips'):
        manifest_path = Path(request['timingForClips'])
        manifest = json.loads(manifest_path.read_text(encoding='utf-8'))
        timings, root_tracks = {}, array('f')
        curve_hz = request.get('runtimeCurveHz', 0)
        curve_options = None
        if curve_hz:
            curve_options = unreal.AnimPoseEvaluationOptions()
            curve_options.set_editor_property('evaluation_type', unreal.AnimDataEvalType.COMPRESSED)
            curve_options.set_editor_property('optional_skeletal_mesh', unreal.load_asset(MESH))
            curve_options.set_editor_property('incorporate_root_motion_into_pose', False)
            curve_options.set_editor_property('evaluate_curves', True)
        for clip in manifest['clips']:
            asset = unreal.load_asset(clip['path'])
            timing = describe_timing(asset, curve_options, curve_hz)
            if request.get('rootTracks'):
                timing['rootTrack'] = {'first': len(root_tracks) // 7, 'count': clip['count'], 'rate': manifest['rate']}
                for tick in range(clip['count']):
                    time = min(tick / manifest['rate'], clip['duration'])
                    root_tracks.extend(transform_values(unreal.AnimationLibrary.extract_root_track_transform(asset, time)))
            timings[clip['path']] = timing
        (destination / 'clip-timing.json').write_text(json.dumps(timings, separators=(',', ':')) + '\n', encoding='utf-8')
        if root_tracks:
            with (destination / 'root-tracks.bin').open('wb') as output:
                root_tracks.tofile(output)
        unreal.log(f'GASP clip timing export: {len(timings)} sequences')
        return

    mesh = unreal.load_asset(MESH)
    if isinstance(request, list) or request.get('exportMesh', True):
        options = unreal.GLTFExportOptions()
        options.set_editor_property('export_animation_sequences', False)
        options.set_editor_property('export_vertex_colors', False)
        if not unreal.GLTFExporter.export_to_gltf(mesh, str(destination / 'GaspMannequin.glb'), options, []):
            raise RuntimeError('Could not export the stock GASP mannequin')

    component = unreal.SkeletalMeshComponent()
    component.set_skinned_asset_and_update(mesh)
    bones = [str(component.get_bone_name(i)) for i in range(component.get_num_bones())]
    if not bones or bones[0] != 'root':
        raise RuntimeError(f'Unexpected GASP skeleton: {bones}')
    parents = [bones.index(parent) if parent in bones else -1 for parent in
               (str(component.get_parent_bone(bone)) for bone in bones)]
    if any(parent < 0 or parent >= i for i, parent in enumerate(parents[1:], 1)):
        raise RuntimeError('Expected a parent-ordered GASP skeleton')

    registry = unreal.AssetRegistryHelpers.get_asset_registry()
    registry.scan_paths_synchronous([ANIMATIONS], force_rescan=False)
    entries = registry.get_assets_by_path(ANIMATIONS, recursive=True)
    asset_path = lambda entry: f'{entry.package_name}.{entry.asset_name}'
    available = {asset_path(entry): entry for entry in entries}
    sequence_paths = {str(entry.asset_name): asset_path(entry) for entry in entries
                      if str(entry.asset_class_path.asset_name) == 'AnimSequence'}
    selected = set(sequence_paths[name] for name in request) if isinstance(request, list) else set(request.get('assets', []))
    if isinstance(request, dict) and request.get('allPlanar'):
        roots = tuple(f'{ANIMATIONS}/{folder}/' for folder in PLANAR_FOLDERS)
        selected.update(path for path, entry in available.items() if path.startswith(roots)
                        and str(entry.asset_class_path.asset_name) in ('AnimSequence', 'BlendSpace1D'))
    blend_spaces = []
    for path in sorted(selected):
        asset = available[path].get_asset()
        if isinstance(asset, unreal.BlendSpace1D):
            row = describe_blend_space(asset)
            blend_spaces.append(row)
            selected.remove(path)
            selected.update(sample['path'] for sample in row['samples'])
        elif not isinstance(asset, unreal.AnimSequence):
            raise ValueError(f'Unsupported planar animation asset {path} ({asset.get_class().get_name()})')
    if not selected:
        raise ValueError('No sequence dependencies selected')
    runtime = isinstance(request, dict) and request.get('runtimePoses', False)
    evaluation = None
    if runtime:
        evaluation = unreal.AnimPoseEvaluationOptions()
        evaluation.set_editor_property('evaluation_type', unreal.AnimDataEvalType.COMPRESSED)
        evaluation.set_editor_property('optional_skeletal_mesh', mesh)
        evaluation.set_editor_property('incorporate_root_motion_into_pose', False)
        evaluation.set_editor_property('evaluate_curves', False)

    data, clips = array('f'), []
    for path in sorted(selected):
        asset = available[path].get_asset()
        name = asset.get_name()
        duration = float(asset.get_play_length())
        count = math.ceil(duration * RATE - 1e-5) + 1
        first = len(data) // (len(bones) * 7)
        times = [min(tick / RATE, duration) for tick in range(count)]
        if evaluation is None:
            frames = (unreal.AnimationLibrary.get_bone_poses_for_time(asset, bones, time, False, mesh) for time in times)
        else:
            frames = sample_runtime(asset, times, evaluation, bones)
        for frame in frames:
            for transform in frame:
                data.extend(transform_values(transform))
        if len(data) != (first + count) * len(bones) * 7:
            raise RuntimeError(f'Short samples in {name}')
        markers = [{'name': str(marker.get_editor_property('marker_name')),
                    'time': marker.get_editor_property('time')}
                   for marker in unreal.AnimationLibrary.get_animation_sync_markers(asset)]
        clips.append({'name': name, 'path': path, 'first': first, 'count': count, 'duration': duration,
                      'rate': asset.get_editor_property('rate_scale'), 'markers': markers,
                      'rootMotion': asset.get_editor_property('enable_root_motion'),
                      'forceRootLock': asset.get_editor_property('force_root_lock'),
                      'rootMotionRootLock': str(asset.get_editor_property('root_motion_root_lock'))})
        unreal.log(f'GASP export: {name} ({count} samples)')

    (destination / 'clips.json').write_text(json.dumps({'version': 1, 'rate': RATE, 'bones': bones,
        'parents': parents, 'clips': clips, 'blendSpaces': blend_spaces, 'runtimePoses': runtime}, indent=2) + '\n', encoding='utf-8')
    with (destination / 'clips.bin').open('wb') as output:
        data.tofile(output)
    unreal.log(f'GASP export: {len(clips)} clips and {len(bones)} bones')


if __name__ == '__main__':
    main()
