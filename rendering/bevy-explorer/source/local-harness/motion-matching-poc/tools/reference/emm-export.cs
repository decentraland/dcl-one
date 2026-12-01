#if UNITY_EDITOR
using System;
using System.IO;
using System.Linq;
using MotionMatching;
using UnityEditor;
using UnityEditor.SceneManagement;
using UnityEngine;

public static class EmmExport
{
    [Serializable]
    private sealed class Settings
    {
        public string scene, dataset, search;
        public bool inertialize, footLock;
        public float searchSeconds, halfLife, responsiveness, quality, footUnlockDistance, maxSpeed;
        public float[] featureWeights;
    }

    [Serializable]
    private sealed class Bind
    {
        public string[] names, humanoid;
        public Quaternion[] rotations;
        public float upperLeg, lowerLeg;
        public Vector3 forward, up;
    }

    [Serializable] private struct Circle { public string name; public float x, z, radius; }
    [Serializable] private sealed class Environment { public Circle[] circles; }

    public static void Replay()
    {
        EditorSceneManager.OpenScene("Assets/EnvironmentMotionMatching/Scenes/EMM_NoDependencies/00_Environment_MainDemo.unity");
        EditorApplication.EnterPlaymode();
    }

    public static void Export()
    {
        string path = Path.GetFullPath("../../emm-port-data");
        Directory.CreateDirectory(path);
        EditorSceneManager.OpenScene("Assets/EnvironmentMotionMatching/Scenes/EMM_NoDependencies/00_Environment_MainDemo.unity");
        var matching = UnityEngine.Object.FindFirstObjectByType<MotionMatchingController>();
        var controller = (CrowdCharacterController)matching.CharacterController;
        var origin = controller.transform;
        var environment = new Environment {
            circles = UnityEngine.Object.FindObjectsByType<Obstacle>(FindObjectsSortMode.None)
                .Where(o => o.IsStatic && o != controller.IgnoreObstacle)
                .Select(o => {
                    var local = origin.InverseTransformPoint(o.transform.position);
                    return new Circle { name = o.name, x = local.x, z = local.z, radius = o.Radius };
                }).ToArray(),
        };
        File.WriteAllText(Path.Combine(path, "environment.json"), JsonUtility.ToJson(environment, true));
        var data = matching.MMData;
        var poses = data.GetOrImportPoseSet();
        new PoseSerializer().Serialize(poses, path, data.name);
        var features = data.GetOrImportFeatureSet();
        new FeatureSerializer().Serialize(features, data, path, data.name);
        var search = (EnvironmentMotionMatchingSearch)matching.Search;
        features.GetEnvironmentAccelerationStructures(search.EnvironmentAccelerationConsts, out var indices);
        using (var writer = new BinaryWriter(File.Create(Path.Combine(path,"adaptive.bin"))))
            foreach (var index in indices) writer.Write(index);
        var tpose = data.AnimationDataTPose.GetAnimation();
        var joints = poses.Skeleton.Joints;
        var bind = new Bind { names = new string[joints.Count], rotations = new Quaternion[joints.Count], humanoid = new string[joints.Count] };
        for (int i = 0; i < joints.Count; i++)
        {
            bind.names[i] = joints[i].Name;
            bind.humanoid[i] = joints[i].Type.ToString();
            bind.rotations[i] = i == 0 ? Quaternion.identity : tpose.GetWorldRotation(tpose.Skeleton.Joints[i - 1], 0);
            if (joints[i].Type == HumanBodyBones.LeftLowerLeg) bind.upperLeg = joints[i].LocalOffset.magnitude;
            if (joints[i].Type == HumanBodyBones.LeftFoot) bind.lowerLeg = joints[i].LocalOffset.magnitude;
        }
        bind.forward = bind.rotations[1] * (Vector3)data.HipsForwardLocalVector;
        bind.up = bind.rotations[1] * (Vector3)data.HipsUpLocalVector;
        File.WriteAllText(Path.Combine(path, "bind.json"), JsonUtility.ToJson(bind, true));

        var setup = new Settings
        {
            scene = matching.gameObject.scene.name,
            dataset = data.name,
            search = matching.Search.GetType().Name,
            searchSeconds = matching.SearchTime,
            inertialize = matching.Inertialize,
            footLock = matching.FootLock,
            halfLife = matching.InertializeHalfLife,
            responsiveness = matching.Responsiveness,
            quality = matching.Quality,
            footUnlockDistance = matching.FootUnlockDistance,
            featureWeights = matching.FeatureWeights,
            maxSpeed = controller.MaxSpeed,
        };
        File.WriteAllText(Path.Combine(path, "settings.json"), JsonUtility.ToJson(setup, true));
        Debug.Log("EMM portable export complete: " + path);
    }
}
#endif
