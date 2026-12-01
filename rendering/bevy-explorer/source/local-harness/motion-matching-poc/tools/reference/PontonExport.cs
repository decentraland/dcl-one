#if UNITY_EDITOR
using System;
using System.IO;
using MotionMatching;
using UnityEditor;
using UnityEditor.SceneManagement;
using UnityEngine;

public static class PontonExport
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
        public string[] names;
        public Quaternion[] rotations;
        public float upperLeg, lowerLeg;
        public Vector3 forward, up;
    }

    public static void Export()
    {
        string path = Path.GetFullPath("../ponton-port-data");
        Directory.CreateDirectory(path);
        EditorSceneManager.OpenScene("Assets/Examples/Scenes/01_Advanced/ExampleThirdPerson.unity");
        var matching = UnityEngine.Object.FindFirstObjectByType<MotionMatchingController>();
        var controller = (SpringCharacterController)matching.CharacterController;
        var data = matching.MMData;
        var poses = data.GetOrImportPoseSet();
        new PoseSerializer().Serialize(poses, path, data.name);
        new FeatureSerializer().Serialize(data.GetOrImportFeatureSet(), data, path, data.name);
        var tpose = data.AnimationDataTPose.GetAnimation();
        var joints = poses.Skeleton.Joints;
        var bind = new Bind { names = new string[joints.Count], rotations = new Quaternion[joints.Count] };
        for (int i = 0; i < joints.Count; i++)
        {
            bind.names[i] = joints[i].Name;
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
        Debug.Log("Ponton portable export complete: " + path);
    }
}
#endif
