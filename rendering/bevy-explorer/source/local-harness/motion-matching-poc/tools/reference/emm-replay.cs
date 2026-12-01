#if UNITY_EDITOR
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using Unity.Collections;
using MotionMatching;
using Unity.Mathematics;
using UnityEngine;

[DefaultExecutionOrder(-500)]
public sealed class EmmReplay : MonoBehaviour
{
    [Serializable] private sealed class Scenario
    {
        public string id;
        public int fps;
        public float settle, duration;
        public bool emptyPlane;
        public InputEvent[] events;
    }

    [Serializable] private struct InputEvent { public float t, fwd, right; public bool walk; }

    [Serializable] private sealed class Trace
    {
        public string scenario, unity, scene, dataset;
        public float maxSpeed, searchSeconds;
        public int disabledObstacles;
        public bool inertialization, footLock, fixedTime;
        public List<Frame> frames = new();
    }

    [Serializable] private struct Frame
    {
        public float t, fwd, right, simulationYaw, avatarYaw;
        public float dt, searchTimeLeft;
        public int pose, sourceClip, nearbyPenalties;
        public bool walk;
        public Vector3 simulation, avatar, leftToe, rightToe, bryceLeftToe, bryceRightToe, bryceHead;
        public bool leftContact, rightContact;
        public double wallMs;
        public float[] rig;
    }

    private readonly Stopwatch clock = new();
    private Scenario scenario;
    private Trace trace;
    private CrowdCharacterController controller;
    private object search;
    private FieldInfo penaltyCount;
    private float runSpeed;
    private MotionMatchingController matching;
    private Transform leftToe, rightToe;
    private Transform displayLeft, displayRight, displayHead;
    private Transform[] displayedJoints;
    private int[] displayedSources;
    private Camera captureCamera;
    private RenderTexture captureTarget;
    private string output;
    private double startTime;
    private int input = -1;
    private float2 previousDirection;
    private int picture;
    private int imageStart = -1, imageEnd = -1;
    private static readonly float[] PictureTimes = { 0f, 0.8f, 1.48f, 1.58f, 1.68f, 1.8f, 2.0f, 2.4f, 3f, 3.2f, 3.45f, 4.2f };

    [RuntimeInitializeOnLoadMethod(RuntimeInitializeLoadType.AfterSceneLoad)]
    private static void Install()
    {
        if (Array.IndexOf(Environment.GetCommandLineArgs(), "-parityScenario") >= 0)
            new GameObject(nameof(EmmReplay)).AddComponent<EmmReplay>();
    }

    private void Start()
    {
        string[] args = Environment.GetCommandLineArgs();
        scenario = JsonUtility.FromJson<Scenario>(File.ReadAllText(args[Array.IndexOf(args, "-parityScenario") + 1]));
        output = args[Array.IndexOf(args, "-parityOutput") + 1];
        Directory.CreateDirectory(output);

        matching = FindFirstObjectByType<MotionMatchingController>();
        controller = (CrowdCharacterController)matching.CharacterController;
        int disabledObstacles = 0;
        if (scenario.emptyPlane)
        {
            foreach (var obstacle in FindObjectsByType<Obstacle>(FindObjectsSortMode.None))
            {
                if (!obstacle.enabled) continue;
                obstacle.enabled = false;
                disabledObstacles++;
            }
        }
        foreach (var source in FindObjectsByType<InputCharacterController>(FindObjectsSortMode.None)) source.enabled = false;
        foreach (var source in FindObjectsByType<DemoInputController>(FindObjectsSortMode.None)) source.enabled = false;
        const BindingFlags flags = BindingFlags.Instance | BindingFlags.NonPublic;
        search = typeof(MotionMatchingController).GetField("SearchInstance",flags).GetValue(matching);
        penaltyCount = typeof(EnvironmentMotionMatchingSearch).GetField("VisualDebugElements",flags);
        runSpeed = controller.MaxSpeed;
        matching.FootLock |= Array.IndexOf(args, "-parityFootLock") >= 0;

        var joints = matching.PoseSet.Skeleton.Joints;
        foreach (var joint in joints) if (joint.Type == HumanBodyBones.LeftToes) leftToe = matching.SkeletonTransforms[joint.Index];
        foreach (var joint in joints) if (joint.Type == HumanBodyBones.RightToes) rightToe = matching.SkeletonTransforms[joint.Index];
        if (leftToe == null || rightToe == null)
            throw new InvalidOperationException("Expected toes on the sample's displayed humanoid rig");
        var renderer = FindFirstObjectByType<MotionMatchingSkinnedMeshRenderer>();
        var model = renderer.GetComponent<Animator>();
        if (Array.IndexOf(args, "-recordRightRig") >= 0) {
            displayedJoints = (Transform[])typeof(MotionMatchingSkinnedMeshRenderer).GetField("TargetBones",flags).GetValue(renderer);
            var source = (Transform[])typeof(MotionMatchingSkinnedMeshRenderer).GetField("SourceBones",flags).GetValue(renderer);
            displayedSources = Array.ConvertAll(source, bone => Array.IndexOf(matching.SkeletonTransforms, bone));
        }
        displayLeft = model.GetBoneTransform(HumanBodyBones.LeftToes);
        displayRight = model.GetBoneTransform(HumanBodyBones.RightToes);
        displayHead = model.GetBoneTransform(HumanBodyBones.Head);
        int imageArg = Array.IndexOf(args, "-emmImageTicks");
        if (imageArg >= 0) {
            string[] ticks = args[imageArg + 1].Split(':');
            if (ticks.Length != 2 || !int.TryParse(ticks[0], out imageStart) || !int.TryParse(ticks[1], out imageEnd)
                || imageStart < 0 || imageEnd < imageStart) throw new ArgumentException("Expected -emmImageTicks first:last");
        }
        if (imageArg >= 0 || Array.IndexOf(args, "-emmImages") >= 0) {
            captureCamera=new GameObject("EMM replay camera").AddComponent<Camera>();
            captureCamera.CopyFrom(Camera.main);
            captureCamera.enabled=false;
            captureCamera.fieldOfView=37;
            captureCamera.aspect=1.5f;
            captureTarget=new RenderTexture(720,480,24);
            captureCamera.targetTexture=captureTarget;
        }

        trace = new Trace {
            scenario = scenario.id, unity = Application.unityVersion, scene = gameObject.scene.name,
            dataset = matching.MMData.name, maxSpeed = controller.MaxSpeed, searchSeconds = matching.SearchTime,
            inertialization = matching.Inertialize, footLock = matching.FootLock,
            disabledObstacles = disabledObstacles,
            fixedTime = Array.IndexOf(args, "-parityRealtime") < 0,
        };
        Application.runInBackground = true;
        if (trace.fixedTime) Time.captureFramerate = scenario.fps;
        startTime = Time.timeAsDouble;
        clock.Start();
    }

    private float ScenarioTime => (float)(Time.timeAsDouble - startTime) - scenario.settle;

    private void Update()
    {
        while (input + 1 < scenario.events.Length && scenario.events[input + 1].t <= ScenarioTime + 0.0001f)
        {
            InputEvent next = scenario.events[++input];
            controller.MaxSpeed = next.walk ? runSpeed / 2 : runSpeed;
            // The sample's Unity Input System 2DVector composite delivers a unit diagonal.
            float2 stick = new float2(next.right, next.fwd);
            stick /= math.max(1f, math.length(stick));
            next.right = stick.x;
            next.fwd = stick.y;
            scenario.events[input] = next;
            // Native walk changes the speed on its own input path. Rewriting
            // a stationary direction would force an artificial search.
            if (!stick.Equals(previousDirection))
            {
                controller.SetMovementDirection(stick);
                previousDirection = stick;
            }
        }
    }

    private void LateUpdate()
    {
        float t = ScenarioTime;
        if (input < 0) return;
        if (t >= scenario.duration)
        {
            File.WriteAllText(Path.Combine(output, "trace.json"), JsonUtility.ToJson(trace));
            UnityEditor.EditorApplication.Exit(0);
            enabled = false;
            return;
        }

        matching.PoseSet.GetPose(matching.CurrentFrame, out PoseVector pose, out int clip);
        Transform avatar = matching.SkeletonTransforms[0];
        InputEvent move = scenario.events[input];
        trace.frames.Add(new Frame {
            t = t, dt = Time.deltaTime, searchTimeLeft = matching.SearchTimeLeft,
            fwd = move.fwd, right = move.right, walk = move.walk, simulation = controller.transform.position,
            simulationYaw = controller.transform.eulerAngles.y, avatar = avatar.position, avatarYaw = avatar.eulerAngles.y,
            leftToe = leftToe.position, rightToe = rightToe.position, pose = matching.CurrentFrame, sourceClip = clip,
            bryceLeftToe = displayLeft.position, bryceRightToe = displayRight.position, bryceHead = displayHead.position,
            leftContact = pose.LeftFootContact, rightContact = pose.RightFootContact, wallMs = clock.Elapsed.TotalMilliseconds,
            nearbyPenalties = ((NativeArray<int>)penaltyCount.GetValue(search))[0], rig = RecordRig(avatar.position),
        });
        int tick = trace.frames.Count - 1;
        bool captureFrame = imageStart >= 0 ? tick >= imageStart && tick <= imageEnd
            : picture < PictureTimes.Length && t + 0.0001f >= PictureTimes[picture];
        if (captureCamera && trace.fixedTime && captureFrame) {
            var pivot=avatar.position + Vector3.up*.89f;
            captureCamera.transform.position=pivot+new Vector3(2.15f,.33f,-2.35f);
            captureCamera.transform.LookAt(pivot);
            captureCamera.Render();
            var previous=RenderTexture.active;
            RenderTexture.active=captureTarget;
            var texture=new Texture2D(captureTarget.width,captureTarget.height,TextureFormat.RGB24,false);
            texture.ReadPixels(new Rect(0,0,texture.width,texture.height),0,0);
            texture.Apply();
            string filename = imageStart >= 0 ? $"tick-{tick:D4}.png" : $"{picture++:D2}.png";
            File.WriteAllBytes(Path.Combine(output,filename),texture.EncodeToPNG());
            Destroy(texture);
            RenderTexture.active=previous;
        }
    }

    private float[] RecordRig(Vector3 origin)
    {
        if (displayedJoints == null) return null;
        var bones = new float[8 * displayedJoints.Length];
        origin.y = 0;
        for (int i = 0; i < displayedJoints.Length; i++) {
            var joint = displayedJoints[i];
            var p = joint.position - origin;
            var q = joint.rotation;
            int offset = i * 8;
            bones[offset] = displayedSources[i];
            bones[offset+1] = p.x;
            bones[offset+2] = p.y;
            bones[offset+3] = p.z;
            bones[offset+4] = q.x;
            bones[offset+5] = q.y;
            bones[offset+6] = q.z;
            bones[offset+7] = q.w;
        }
        return bones;
    }
}


#endif
