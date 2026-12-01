"""Read the original Rin FBX with Blender. Leave its native mesh, weights and materials together."""
import json
from pathlib import Path

import bpy

local=Path(__file__).resolve().parents[2]/".local"
source=local/"o3de-upstream/Gems/MotionMatching/Assets/Character/Rin.fbx"
dest=local/"o3de-port-data"
bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.import_scene.fbx(filepath=str(source),use_anim=False,ignore_leaf_bones=False)
objects=[{"name":o.name,"type":o.type,"vertices":len(o.data.vertices) if o.type=="MESH" else 0}
         for o in bpy.context.scene.objects]
images=[{"name":im.name,"file":im.filepath,"packed":bool(im.packed_file)} for im in bpy.data.images]
(dest/"Rin-import.json").write_text(json.dumps({"objects":objects,"images":images},indent=2))
bpy.ops.export_scene.gltf(filepath=str(dest/"Rin-source.glb"),export_format="GLB",
    export_animations=False,export_cameras=False,export_lights=False,export_all_influences=False)
