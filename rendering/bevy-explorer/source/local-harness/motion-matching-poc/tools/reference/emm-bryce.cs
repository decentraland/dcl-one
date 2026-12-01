#if UNITY_EDITOR
using System;
using System.IO;
using System.Linq;
using System.Collections.Generic;
using System.Reflection;
using MotionMatching;
using UnityEngine;
using UnityEditor;
using UnityEditor.SceneManagement;

// Export Unity's actual skinned mesh, bind matrices and runtime humanoid mapping together.
public sealed class EmmBryceCapture : MonoBehaviour
{
    [Serializable] public class Bone {
        public string name;
        public int parent, source, controlledParent;
        public float[] world, align;
        public Vector3 offset;
    }
    [Serializable] public class MeshInfo {
        public int verts;
        public string[] materials;
        public int[] submeshes, joints;
        public float[] inverseBind;
    }
    [Serializable] public class Model {
        public Bone[] bones;
        public MeshInfo[] meshes;
        public bool toeCorrection;
        public Vector3 toeSoleOffset;
    }
    public static void StartExport() {
        var joe = Environment.GetCommandLineArgs().Contains("-pontonJoe");
        string fbx = joe ? "Assets/Examples/Assets/Models/Joe/Joe.fbx" : "Assets/EnvironmentMotionMatching/Assets/Models/Bryce/bryce.fbx";
        var importer = (ModelImporter)AssetImporter.GetAtPath(fbx);
        if (!importer.isReadable) { importer.isReadable = true; importer.SaveAndReimport(); }
        EditorSceneManager.OpenScene(joe ? "Assets/Examples/Scenes/01_Advanced/ExampleThirdPerson.unity" :
            "Assets/EnvironmentMotionMatching/Scenes/EMM_NoDependencies/00_Environment_MainDemo.unity");
        EditorApplication.EnterPlaymode();
    }
    [RuntimeInitializeOnLoadMethod(RuntimeInitializeLoadType.AfterSceneLoad)]
    static void Install() {
        if (Environment.GetCommandLineArgs().Any(arg=>arg=="-emmBryce" || arg=="-pontonJoe"))
            new GameObject(nameof(EmmBryceCapture)).AddComponent<EmmBryceCapture>();
    }
    static T Field<T>(object owner, string field) => (T)owner.GetType().GetField(field, BindingFlags.NonPublic|BindingFlags.Instance).GetValue(owner);
    static float[] Matrix(Matrix4x4 m) => Enumerable.Range(0,16).Select(i=>m[i]).ToArray();
    static void Write(BinaryWriter w, Vector3 v) { w.Write(v.x); w.Write(v.y); w.Write(v.z); }
    void LateUpdate() {
        try { Capture(); EditorApplication.Exit(0); }
        catch (Exception e) { Debug.LogException(e); EditorApplication.Exit(2); }
        enabled = false;
    }
    void Capture() {
        bool joe=Environment.GetCommandLineArgs().Contains("-pontonJoe");
        string path = Path.GetFullPath(joe ? "../ponton-port-data" : "../../emm-port-data");
        string prefix=joe?"joe":"bryce";
        var display = FindFirstObjectByType<MotionMatchingSkinnedMeshRenderer>();
        var target = Field<Transform[]>(display,"TargetBones");
        var source = Field<Transform[]>(display,"SourceBones");
        var sourceRest = Field<Quaternion[]>(display,"SourceTPose");
        var targetRest = Field<Quaternion[]>(display,"TargetTPose");
        var correction = Field<Quaternion>(display,"HipsCorrection");
        var renders = display.GetComponentsInChildren<SkinnedMeshRenderer>();
        // Drop the avatar placement transform; retain all armature scales from the FBX.
        var origin = Matrix4x4.Translate(-display.transform.position);
        var mesh = new Model { toeCorrection=display.AvoidToesFloorPenetration, toeSoleOffset=display.ToesSoleOffset };
        var bones = new List<Transform>();
        void Add(Transform t) {
            if (t == null || t == display.transform || bones.Contains(t)) return;
            Add(t.parent);
            bones.Add(t);
        }
        foreach (var t in target) Add(t);
        foreach (var render in renders) foreach(var t in render.bones) Add(t);
        mesh.bones = bones.Select(t => {
            int i = Array.IndexOf(target,t);
            Transform parent=t.parent;
            while(parent!=null && Array.IndexOf(target,parent)<0) parent=parent.parent;
            var q = i<0 ? Quaternion.identity : Quaternion.Inverse(sourceRest[i])*correction*targetRest[i];
            return new Bone { name=t.name, parent=bones.IndexOf(t.parent), source=i<0 ? -1 : Array.IndexOf(display.MotionMatching.SkeletonTransforms,source[i]),
                controlledParent=bones.IndexOf(parent), world=Matrix(origin*t.localToWorldMatrix),
                align=new[]{q.x,q.y,q.z,q.w}, offset=parent==null ? Vector3.zero : Quaternion.Inverse(parent.rotation)*(t.position-parent.position) };
        }).ToArray();
        mesh.meshes = new MeshInfo[renders.Length];
        for (int r=0;r<renders.Length;r++) {
            var render=renders[r];
            var skin=render.sharedMesh;
            var mw=origin*render.localToWorldMatrix;
            var data = new MeshInfo {verts=skin.vertexCount,
                materials=render.sharedMaterials.Select(m=>m.name).ToArray(),
                joints=render.bones.Select(t=>bones.IndexOf(t)).ToArray(), submeshes=new int[skin.subMeshCount],
                inverseBind=skin.bindposes.SelectMany(bind=>Matrix(bind*mw.inverse)).ToArray() };
            mesh.meshes[r]=data;
            using var w=new BinaryWriter(File.Create(Path.Combine(path,$"{prefix}-{r}.bin")));
            foreach(var v in skin.vertices) Write(w,mw.MultiplyPoint3x4(v));
            foreach(var v in skin.normals) Write(w,mw.inverse.transpose.MultiplyVector(v).normalized);
            foreach(var v in skin.uv) { w.Write(v.x); w.Write(v.y); }
            foreach(var s in skin.boneWeights) {
                w.Write((ushort)s.boneIndex0); w.Write((ushort)s.boneIndex1); w.Write((ushort)s.boneIndex2); w.Write((ushort)s.boneIndex3);
            }
            foreach(var s in skin.boneWeights) { w.Write(s.weight0); w.Write(s.weight1); w.Write(s.weight2); w.Write(s.weight3); }
            for (int sub=0;sub<skin.subMeshCount;sub++) {
                var triangles=skin.GetTriangles(sub); data.submeshes[sub]=triangles.Length;
                foreach (int index in triangles) w.Write(index);
            }
        }
        File.WriteAllText(Path.Combine(path,prefix+".json"),JsonUtility.ToJson(mesh));
    }
}
#endif
