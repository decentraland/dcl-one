using System;
using System.IO;
using System.Linq;
using Kinema.MotionMatching;
using UnityEditor;
using UnityEditor.Build.Reporting;
using UnityEditor.SceneManagement;
using UnityEngine;

public static class KinemaGroundBuild
{
    [Serializable] private sealed class MatcherData
    {
        public int dimension, frameRate;
        public float[] features, mean, std, trajectoryTimes, footPhases;
        public string[] queryBones;
        public MotionFrameInfo[] frames;
        public RootClip[] clips;
    }

    [Serializable] private sealed class RootClip
    {
        public string source;
        public float length;
        public int startFrame, frameCount;
        public bool loop;
        public RootCurve[] curves;
    }

    [Serializable] private sealed class RootCurve
    {
        public string property;
        public RootKey[] keys;
    }

    [Serializable] private sealed class RootKey
    {
        public float time, value, inTangent, outTangent, inWeight, outWeight;
        public int weightedMode;
    }

    [Serializable] private sealed class QueryPoseData
    {
        public QueryJoint[] joints;
        public int[] queryIndices;
        public QueryClip[] clips;
    }

    [Serializable] private sealed class QueryJoint
    {
        public string name;
        public int parent;
        public Vector3 position, scale;
        public Quaternion rotation;
    }

    [Serializable] private sealed class QueryClip { public RootCurve[] curves; }

    public static void Build()
    {
        string output = OutputDirectory();
        WriteSourceData(output);
        string scene = Directory.GetFiles("Assets", "KinemaTestScene.unity", SearchOption.AllDirectories)
            .Single().Replace('\\', '/');
        var result = BuildPipeline.BuildPlayer(new BuildPlayerOptions {
            scenes = new[] { scene },
            locationPathName = Path.Combine(output, "KinemaGround.exe"),
            target = BuildTarget.StandaloneWindows64,
        }).summary.result;
        Debug.Log("[KinemaGroundBuild] " + result);
        EditorApplication.Exit(result == BuildResult.Succeeded ? 0 : 1);
    }

    public static void Export()
    {
        WriteSourceData(OutputDirectory());
        EditorApplication.Exit(0);
    }

    public static void ExportVisual()
    {
        WritePoseData(OutputDirectory(), LoadDatabase(), true);
        EditorApplication.Exit(0);
    }

    private static string OutputDirectory()
    {
        string output = KinemaGroundCapture.Arg("-kinemaGroundBuildOut");
        if (string.IsNullOrEmpty(output)) throw new ArgumentException("Pass -kinemaGroundBuildOut");
        Directory.CreateDirectory(output);
        return output;
    }

    // Export only normalized search values and procedural root curves. The
        // licensed source rig, mesh, materials and animation assets stay in Unity.
    private static MotionMatchingDatabase LoadDatabase()
    {
        string asset = Directory.GetFiles("Assets", "KinemaDemoConfigDatabase.asset",
            SearchOption.AllDirectories).Single().Replace('\\', '/');
        var db = AssetDatabase.LoadAssetAtPath<MotionMatchingDatabase>(asset);
        if (!db || !db.IsValid) throw new InvalidOperationException("The generated stock database is required");
        return db;
    }

    private static void WriteSourceData(string output)
    {
        var db = LoadDatabase();
        var rows = Enumerable.Range(0, db.FrameCount);
        var data = new MatcherData {
            dimension = db.Dimension,
            frameRate = db.BakeFrameRate,
            features = db.Features,
            mean = db.FeatureMean,
            std = db.FeatureStd,
            trajectoryTimes = db.Schema.TrajectoryTimes,
            queryBones = db.Schema.BoneNames,
            footPhases = rows.Select(db.GetFootPhase).ToArray(),
            frames = rows.Select(db.GetFrame).ToArray(),
            clips = Enumerable.Range(0, db.ClipCount).Select(i => ExportRoot(db.GetClip(i))).ToArray()
        };
        File.WriteAllText(Path.Combine(output, "matcher-source.json"), JsonUtility.ToJson(data));
        WritePoseData(output, db, false);
    }

    // Export only the procedural channels needed for the search feedback.
    // The local scratch export contains no visible animation or renderable rig.
    private static void WritePoseData(string output, MotionMatchingDatabase db, bool visual)
    {
        string scene = Directory.GetFiles("Assets", "KinemaTestScene.unity", SearchOption.AllDirectories)
            .Single().Replace('\\', '/');
        EditorSceneManager.OpenScene(scene);
        Transform root = UnityEngine.Object.FindFirstObjectByType<MotionMatchingController>().transform;
        Transform[] hierarchy = root.GetComponentsInChildren<Transform>(true);
        Transform[] query = db.Schema.BoneNames.Select(name => hierarchy.Single(joint => joint.name == name)).ToArray();
        var source = visual ? hierarchy.Where(joint => joint.name.StartsWith("mixamorig1:")).ToArray() : query;
        Transform[] joints = source.SelectMany(joint => Chain(joint, root)).Distinct()
            .OrderBy(joint => AnimationUtility.CalculateTransformPath(joint, root).Count(ch => ch == '/'))
            .ToArray();
        string[] paths = joints.Select(joint => AnimationUtility.CalculateTransformPath(joint, root)).ToArray();
        var data = new QueryPoseData {
            joints = joints.Select(joint => new QueryJoint {
                name = visual ? joint.name : null,
                parent = Array.IndexOf(joints, joint.parent),
                position = joint.localPosition,
                rotation = joint.localRotation,
                scale = joint.localScale,
            }).ToArray(),
            queryIndices = query.Select(joint => Array.IndexOf(joints, joint)).ToArray(),
            clips = Enumerable.Range(0, db.ClipCount).Select(i => {
                AnimationClip clip = db.GetClip(i).Clip;
                var bindings = AnimationUtility.GetCurveBindings(clip);
                return new QueryClip {
                    curves = paths.SelectMany((path, jointIndex) => bindings
                        .Where(binding => binding.path == path && binding.type == typeof(Transform))
                        .Select(binding => ExportCurve(clip, binding, jointIndex + ":"))).ToArray(),
                };
            }).ToArray(),
        };
        File.WriteAllText(Path.Combine(output, visual ? "visual-pose-source.json" : "query-pose-source.json"),
            JsonUtility.ToJson(data));
    }

    private static System.Collections.Generic.IEnumerable<Transform> Chain(Transform joint, Transform root)
    {
        for (Transform current = joint; current != root; current = current.parent)
            yield return current;
    }

    private static RootClip ExportRoot(MotionClipEntry entry)
    {
        var curves = AnimationUtility.GetCurveBindings(entry.Clip)
            .Where(binding => binding.path.Length == 0 && binding.type == typeof(Transform))
            .Select(binding => ExportCurve(entry.Clip, binding, "")).ToArray();
        if (curves.Length == 0) throw new InvalidOperationException("Missing root curves for " + entry.Clip.name);
        return new RootClip {
            source = AssetDatabase.GetAssetPath(entry.Clip),
            length = entry.Length,
            startFrame = entry.StartFrame,
            frameCount = entry.FrameCount,
            loop = entry.IsLooping,
            curves = curves,
        };
    }

    private static RootCurve ExportCurve(AnimationClip clip, EditorCurveBinding binding, string prefix)
    {
        return new RootCurve {
            property = prefix + binding.propertyName,
            keys = AnimationUtility.GetEditorCurve(clip, binding).keys.Select(key => new RootKey {
                time = key.time,
                value = key.value,
                inTangent = key.inTangent,
                outTangent = key.outTangent,
                inWeight = key.inWeight,
                outWeight = key.outWeight,
                weightedMode = (int)key.weightedMode,
            }).ToArray(),
        };
    }
}
