using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using MotionMatching;
using Unity.Mathematics;
using UnityEngine;

[DefaultExecutionOrder(-500)]
public sealed class PontonReplay : MonoBehaviour
{
    [Serializable] private sealed class Scenario
    {
        public string id;
        public int fps;
        public float settle, duration;
        public InputEvent[] events;
    }

    [Serializable] private struct InputEvent { public float t, fwd, right; }

    [Serializable] private sealed class Trace
    {
        public string scenario, unity, scene, dataset;
        public float maxSpeed, searchSeconds;
        public bool inertialization, footLock, fixedTime;
        public List<Frame> frames = new();
    }

    [Serializable] private struct Frame
    {
        public float t, fwd, right, simulationYaw, avatarYaw;
        public int pose, sourceClip;
        public Vector3 simulation, avatar, leftToe, rightToe;
        public bool leftContact, rightContact;
        public double wallMs;
        public float[] query, weights, rig;
    }

    private readonly Stopwatch clock = new();
    private Scenario scenario;
    private Trace trace;
    private SpringCharacterController controller;
    private MotionMatchingController matching;
    private Transform leftToe, rightToe;
    private Transform[] displayedJoints;
    private int[] displayedSources;
    private string output;
    private double startTime;
    private int input = -1;
    private bool recordQuery;
    private HashSet<int> pictureTicks;
    private Camera poseCamera;
    private RenderTexture poseTarget;
    private Texture2D posePixels;
    private int picture;
    private static readonly float[] PictureTimes = { 0f, 0.8f, 1.48f, 1.58f, 1.68f, 1.8f, 2.0f, 2.4f, 3f, 3.2f, 3.45f, 4.2f };

    // Pin the native clock before the scene's first animation update, including warmup.
    [RuntimeInitializeOnLoadMethod(RuntimeInitializeLoadType.BeforeSceneLoad)]
    private static void SetFixtureClock()
    {
        string[] args = Environment.GetCommandLineArgs();
        int index = Array.IndexOf(args, "-parityScenario");
        if (index >= 0 && Array.IndexOf(args, "-parityRealtime") < 0)
            Time.captureFramerate = JsonUtility.FromJson<Scenario>(File.ReadAllText(args[index + 1])).fps;
    }

    [RuntimeInitializeOnLoadMethod(RuntimeInitializeLoadType.AfterSceneLoad)]
    private static void Install()
    {
        if (Array.IndexOf(Environment.GetCommandLineArgs(), "-parityScenario") >= 0)
            new GameObject(nameof(PontonReplay)).AddComponent<PontonReplay>();
    }

    private void Start()
    {
        string[] args = Environment.GetCommandLineArgs();
        scenario = JsonUtility.FromJson<Scenario>(File.ReadAllText(args[Array.IndexOf(args, "-parityScenario") + 1]));
        recordQuery = Array.IndexOf(args, "-parityQuery") >= 0;
        int tickOption = Array.IndexOf(args, "-parityPictureTicks");
        if (tickOption >= 0)
            pictureTicks = new HashSet<int>(Array.ConvertAll(args[tickOption + 1].Split(','), int.Parse));
        output = args[Array.IndexOf(args, "-parityOutput") + 1];
        Directory.CreateDirectory(output);

        matching = FindFirstObjectByType<MotionMatchingController>();
        controller = (SpringCharacterController)matching.CharacterController;
        foreach (InputCharacterController source in FindObjectsByType<InputCharacterController>(FindObjectsSortMode.None))
            source.enabled = false;
        matching.FootLock |= Array.IndexOf(args, "-parityFootLock") >= 0;

        var renderer = FindFirstObjectByType<MotionMatchingSkinnedMeshRenderer>();
        var rig = renderer.GetComponent<Animator>();
        if (Array.IndexOf(args, "-recordRightRig") >= 0)
        {
            const BindingFlags flags = BindingFlags.Instance | BindingFlags.NonPublic;
            displayedJoints = (Transform[])typeof(MotionMatchingSkinnedMeshRenderer).GetField("TargetBones", flags).GetValue(renderer);
            var sources = (Transform[])typeof(MotionMatchingSkinnedMeshRenderer).GetField("SourceBones", flags).GetValue(renderer);
            displayedSources = Array.ConvertAll(sources, bone => Array.IndexOf(matching.SkeletonTransforms, bone));
            if (displayedJoints.Length != displayedSources.Length || Array.Exists(displayedSources, index => index < 0))
                throw new InvalidOperationException("Incomplete Ponton humanoid rig mapping");
        }
        leftToe = rig.GetBoneTransform(HumanBodyBones.LeftToes);
        rightToe = rig.GetBoneTransform(HumanBodyBones.RightToes);
        if (leftToe == null || rightToe == null)
            throw new InvalidOperationException("Expected toes on the sample's displayed humanoid rig");
        if (pictureTicks != null)
        {
            poseCamera = new GameObject("Parity camera").AddComponent<Camera>();
            poseCamera.CopyFrom(Camera.main);
            poseCamera.fieldOfView = 38f;
            poseTarget = new RenderTexture(720, 480, 24);
            poseTarget.Create();
            poseCamera.targetTexture = poseTarget;
            posePixels = new Texture2D(720, 480, TextureFormat.RGB24, false);
        }

        trace = new Trace {
            scenario = scenario.id, unity = Application.unityVersion, scene = gameObject.scene.name,
            dataset = matching.MMData.name, maxSpeed = controller.MaxSpeed, searchSeconds = matching.SearchTime,
            inertialization = matching.Inertialize, footLock = matching.FootLock,
            fixedTime = Array.IndexOf(args, "-parityRealtime") < 0,
        };
        Application.runInBackground = true;
        if (trace.fixedTime) Time.captureFramerate = scenario.fps;
        startTime = Time.timeAsDouble;
        clock.Start();
    }

    private float ScenarioTime => (float)(Time.timeAsDouble - startTime) - scenario.settle;

    private IEnumerator SaveCameraPixels(int tick)
    {
        yield return new WaitForEndOfFrame();
        var previous = RenderTexture.active;
        RenderTexture.active = poseTarget;
        posePixels.ReadPixels(new Rect(0, 0, 720, 480), 0, 0);
        posePixels.Apply();
        RenderTexture.active = previous;
        File.WriteAllBytes(Path.Combine(output, $"tick{tick:D3}.png"), posePixels.EncodeToPNG());
    }

    private void Update()
    {
        while (input + 1 < scenario.events.Length && scenario.events[input + 1].t <= ScenarioTime + 0.0001f)
        {
            InputEvent next = scenario.events[++input];
            controller.SetMovementDirection(new float2(next.right, next.fwd));
        }
    }

    private void LateUpdate()
    {
        float t = ScenarioTime;
        if (input < 0) return;
        if (t >= scenario.duration)
        {
            File.WriteAllText(Path.Combine(output, "trace.json"), JsonUtility.ToJson(trace));
            Application.Quit();
            enabled = false;
            return;
        }

        matching.PoseSet.GetPose(matching.CurrentFrame, out PoseVector pose, out int clip);
        Transform avatar = matching.SkeletonTransforms[0];
        if (poseCamera)
        {
            var center = avatar.position + Vector3.up * .87f;
            poseCamera.transform.position = center + new Vector3(0f, .42f, -3.4f);
            poseCamera.transform.LookAt(center, Vector3.up);
        }
        InputEvent move = scenario.events[input];
        trace.frames.Add(new Frame {
            t = t, fwd = move.fwd, right = move.right, simulation = controller.transform.position,
            simulationYaw = controller.transform.eulerAngles.y, avatar = avatar.position, avatarYaw = avatar.eulerAngles.y,
            leftToe = leftToe.position, rightToe = rightToe.position, pose = matching.CurrentFrame, sourceClip = clip,
            leftContact = pose.LeftFootContact, rightContact = pose.RightFootContact, wallMs = clock.Elapsed.TotalMilliseconds,
            query = recordQuery ? matching.QueryFeature.ToArray() : null,
            weights = recordQuery ? matching.FeaturesWeightsNativeArray.ToArray() : null,
            rig = RecordRig(controller.transform.position),
        });
        if (trace.fixedTime && SystemInfo.graphicsDeviceType != UnityEngine.Rendering.GraphicsDeviceType.Null)
        {
            int tick = Mathf.RoundToInt(t * scenario.fps);
            if (pictureTicks != null && pictureTicks.Contains(tick))
                StartCoroutine(SaveCameraPixels(tick));
            else if (pictureTicks == null && picture < PictureTimes.Length && t + 0.0001f >= PictureTimes[picture])
                ScreenCapture.CaptureScreenshot(Path.Combine(output, $"{picture++:D2}.png"));
        }
    }

    private float[] RecordRig(Vector3 origin)
    {
        if (displayedJoints == null) return null;
        origin.y = 0f;
        var result = new float[8 * displayedJoints.Length];
        for (int i = 0; i < displayedJoints.Length; i++)
        {
            var joint = displayedJoints[i];
            var position = joint.position - origin;
            var rotation = joint.rotation;
            int b = i * 8;
            result[b] = displayedSources[i];
            result[b+1] = position.x;
            result[b+2] = position.y;
            result[b+3] = position.z;
            result[b+4] = rotation.x;
            result[b+5] = rotation.y;
            result[b+6] = rotation.z;
            result[b+7] = rotation.w;
        }
        return result;
    }
}

#if UNITY_EDITOR
public static class BuildPontonReference
{
    public static void Build()
    {
        var args = Environment.GetCommandLineArgs();
        int target = Array.IndexOf(args, "-parityBuildTarget");
        string destination = Path.GetFullPath(target >= 0 ? args[target + 1] : "../ponton-player/PontonReference.exe");
        Directory.CreateDirectory(Path.GetDirectoryName(destination));
        var report = UnityEditor.BuildPipeline.BuildPlayer(new UnityEditor.BuildPlayerOptions {
            scenes = new[] { "Assets/Examples/Scenes/01_Advanced/ExampleThirdPerson.unity" },
            locationPathName = destination,
            target = UnityEditor.BuildTarget.StandaloneWindows64,
        });
        if (report.summary.result != UnityEditor.Build.Reporting.BuildResult.Succeeded)
            throw new InvalidOperationException($"Ponton reference build failed: {report.summary.result}");
    }
}
#endif
