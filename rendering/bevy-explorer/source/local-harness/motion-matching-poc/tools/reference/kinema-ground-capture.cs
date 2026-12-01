using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Reflection;
using Kinema.MotionMatching;
using Kinema.MotionMatching.Samples;
using UnityEngine;
using UnityEngine.InputSystem;
using UnityEngine.InputSystem.LowLevel;

[DefaultExecutionOrder(-10000)]
public sealed class KinemaGroundCapture : MonoBehaviour
{
    [Serializable] private sealed class Tape { public Command[] frames; }
    [Serializable] private sealed class Command
    {
        public float right, forward, yaw;
        public bool walk, sprint;
    }
    [Serializable] private sealed class Sample
    {
        public int tick, clip, frame;
        public float right, forward, cameraYaw, phase, strideWarp;
        public bool grounded, walk, sprint;
        public Vector3 position, intent, rootDelta;
        public Quaternion rotation, deltaRotation;
    }

    [Serializable] private sealed class QuerySample
    {
        public int tick, searches, jumps, selectedFrame, continuedFrame;
        public float dt, time, totalCost, continuationCost;
        public float[] query;
        public Vector3[] positions, velocities, localPositions;
        public Quaternion[] localRotations;
        public Quaternion targetRotation, computedFacing;
    }

    [Serializable] private sealed class VisualSample
    {
        public int tick, jumps;
        public float dt;
        public Vector3[] positions;
        public Quaternion[] rotations;
    }

    private Command[] commands;
    private Command command;
    private CharacterController capsule;
    private MotionMatchingController controller;
    private LocomotionInputProvider input;
    private Animator animator;
    private Transform cameraTransform;
    private Keyboard keyboard;
    private StreamWriter trace;
    private StreamWriter queryTrace;
    private StreamWriter visualTrace;
    private Transform[] visualJoints;
    private VisualSample visualSample;
    private MotionMatchingQuery nativeQuery;
    private Vector3[] queryPositions, queryVelocities;
    private Transform[] queryJoints;
    private Vector3[] queryLocalPositions;
    private Quaternion[] queryLocalRotations;
    private Quaternion previousRotation;
    private FieldInfo continued;
    private readonly List<Key> pressed = new List<Key>(6);
    private int tick;

    public static string Arg(string key)
    {
        var args = Environment.GetCommandLineArgs();
        int i = Array.IndexOf(args, key);
        return i >= 0 && i + 1 < args.Length ? args[i + 1] : null;
    }

    [RuntimeInitializeOnLoadMethod(RuntimeInitializeLoadType.AfterSceneLoad)]
    private static void Attach()
    {
        if (Arg("-kinemaGroundTape") != null)
            new GameObject("Kinema ground capture").AddComponent<KinemaGroundCapture>();
    }

    private void Start()
    {
        try
        {
            commands = JsonUtility.FromJson<Tape>(
                File.ReadAllText(Arg("-kinemaGroundTape"))).frames;
            if (commands == null || commands.Length == 0) throw new ArgumentException("Empty tape");
            input = FindFirstObjectByType<LocomotionInputProvider>();
            capsule = input.GetComponent<CharacterController>();
            controller = input.GetComponent<MotionMatchingController>();
            animator = input.GetComponent<Animator>();
            cameraTransform = Camera.main.transform;
            var followCamera = cameraTransform.GetComponent<FollowCamera>();
            if (!followCamera || !capsule || !controller || !animator)
                throw new InvalidOperationException("The generated stock Kinema scene is required");

            // Replace the test terrain and obstacles with a level plane. The
            // original character, motor, matcher, graph and keyboard remain active.
            foreach (var collider in FindObjectsByType<Collider>(FindObjectsSortMode.None))
                if (collider != capsule) collider.enabled = false;
            var floor = new GameObject("Flat kinetics oracle");
            floor.transform.position = new Vector3(0f, -0.5f, 0f);
            floor.AddComponent<BoxCollider>().size = new Vector3(2000f, 1f, 2000f);

            // The common tape supplies camera heading. This avoids turning
            // the tape into a replay of the native follow camera's smoothing.
            followCamera.enabled = false;
            if (Application.isBatchMode) animator.cullingMode = AnimatorCullingMode.AlwaysAnimate;
            Time.captureFramerate = 60;
            Application.targetFrameRate = Application.isBatchMode ? -1 : 60;
            QualitySettings.vSyncCount = 0;
            InputSystem.settings.updateMode = InputSettings.UpdateMode.ProcessEventsManually;
            keyboard = InputSystem.AddDevice<Keyboard>();

            string output = Arg("-kinemaGroundOut");
            Directory.CreateDirectory(Path.GetDirectoryName(output));
            trace = new StreamWriter(output);
            string visualOutput = Arg("-kinemaGroundPoseOut");
            if (visualOutput != null)
            {
                visualTrace = new StreamWriter(visualOutput);
                visualJoints = controller.GetComponentsInChildren<Transform>(true)
                    .Where(joint => joint.name.StartsWith("mixamorig1:")).ToArray();
                visualTrace.WriteLine(string.Join("\t", visualJoints.Select(joint => joint.name)));
                visualSample = new VisualSample {
                    positions = new Vector3[visualJoints.Length],
                    rotations = new Quaternion[visualJoints.Length]
                };
            }
            string queryOutput = Arg("-kinemaGroundQueryOut");
            if (queryOutput != null)
            {
                queryTrace = new StreamWriter(queryOutput);
                nativeQuery = ControllerField<MotionMatchingQuery>("_query");
                queryPositions = ControllerField<Vector3[]>("_queryBoneWorldPositions");
                queryVelocities = ControllerField<Vector3[]>("_queryBoneVelocities");
                if (nativeQuery == null || queryPositions == null || queryVelocities == null)
                    throw new InvalidOperationException("The native matcher must initialize before capture");
                queryJoints = KinemaGroundBuildOrder(ControllerField<Transform[]>("_queryBones"), controller.transform);
                queryLocalPositions = new Vector3[queryJoints.Length];
                queryLocalRotations = new Quaternion[queryJoints.Length];
                previousRotation = controller.transform.rotation;
                continued = typeof(MotionMatchingController).GetField("_lastCurrentFrame", BindingFlags.Instance | BindingFlags.NonPublic);
            }
        }
        catch (Exception error)
        {
            Debug.LogException(error);
            Application.Quit(1);
        }
    }

    private T ControllerField<T>(string name) where T : class =>
        (T)typeof(MotionMatchingController).GetField(name, BindingFlags.Instance | BindingFlags.NonPublic)
            .GetValue(controller);

    private static Transform[] KinemaGroundBuildOrder(Transform[] bones, Transform root)
    {
        var joints = new List<(Transform joint, int depth)>();
        foreach (Transform bone in bones)
        for (Transform joint = bone; joint != root; joint = joint.parent)
        {
            if (joints.Exists(value => value.joint == joint)) continue;
            int depth = 0;
            for (Transform parent = joint.parent; parent != root; parent = parent.parent) depth++;
            joints.Add((joint, depth));
        }
        return System.Linq.Enumerable.ToArray(System.Linq.Enumerable.Select(
            System.Linq.Enumerable.OrderBy(joints, value => value.depth), value => value.joint));
    }

    private void Update()
    {
        if (trace == null || tick >= commands.Length) return;
        command = commands[tick];
        cameraTransform.rotation = Quaternion.Euler(0f, command.yaw, 0f);
        pressed.Clear();
        if (command.forward > 0) pressed.Add(Key.W);
        if (command.forward < 0) pressed.Add(Key.S);
        if (command.right > 0) pressed.Add(Key.D);
        if (command.right < 0) pressed.Add(Key.A);
        if (command.walk) pressed.Add(Key.LeftCtrl);
        if (command.sprint) pressed.Add(Key.LeftShift);
        InputSystem.QueueStateEvent(keyboard, new KeyboardState(pressed.ToArray()));
        InputSystem.Update();
    }

    private void LateUpdate()
    {
        if (trace == null) return;
        var row = new Sample {
            tick = tick,
            right = command.right,
            forward = command.forward,
            cameraYaw = cameraTransform.eulerAngles.y,
            position = controller.transform.position,
            rotation = controller.transform.rotation,
            intent = input.DesiredVelocity,
            rootDelta = animator.deltaPosition,
            deltaRotation = animator.deltaRotation,
            grounded = capsule.isGrounded,
            clip = controller.CurrentClipIndex,
            frame = controller.CurrentFrame,
            phase = controller.CurrentClipTime,
            strideWarp = controller.CurrentStrideWarp,
            walk = keyboard.leftCtrlKey.isPressed,
            sprint = keyboard.leftShiftKey.isPressed,
        };
        trace.WriteLine(JsonUtility.ToJson(row));
        if (visualTrace != null)
        {
            visualSample.tick = tick;
            visualSample.jumps = controller.TotalJumps;
            visualSample.dt = Time.deltaTime;
            for (int j = 0; j < visualJoints.Length; j++)
            {
                visualSample.positions[j] = visualJoints[j].position;
                visualSample.rotations[j] = visualJoints[j].rotation;
            }
            visualTrace.WriteLine(JsonUtility.ToJson(visualSample));
        }
        if (queryTrace != null)
        {
            var search = controller.LastDebug;
            for (int j = 0; j < queryJoints.Length; j++)
            {
                queryLocalPositions[j] = queryJoints[j].localPosition;
                queryLocalRotations[j] = queryJoints[j].localRotation;
            }
            Vector3 desired = input.DesiredVelocity;
            var target = desired.sqrMagnitude > 1e-6f
                ? Quaternion.LookRotation(desired.normalized, Vector3.up) : previousRotation;
            queryTrace.WriteLine(JsonUtility.ToJson(new QuerySample {
                tick = tick,
                searches = controller.TotalSearches,
                jumps = controller.TotalJumps,
                selectedFrame = search.SelectedFrame,
                continuedFrame = (int)continued.GetValue(controller),
                dt = Time.deltaTime,
                time = Time.time,
                totalCost = search.TotalCost,
                continuationCost = search.ContinuationCost,
                query = nativeQuery.Values,
                positions = queryPositions,
                velocities = queryVelocities,
                localPositions = queryLocalPositions,
                localRotations = queryLocalRotations,
                targetRotation = target,
                computedFacing = desired.magnitude >= 0.3f
                    ? Quaternion.RotateTowards(previousRotation, target, 360f * Time.deltaTime) : previousRotation,
            }));
            previousRotation = controller.transform.rotation;
        }
        if (++tick == commands.Length)
        {
            trace.Dispose();
            trace = null;
            queryTrace?.Dispose();
            queryTrace = null;
            visualTrace?.Dispose();
            visualTrace = null;
            Debug.Log($"[KinemaGround] {tick} native frames");
            Application.Quit(0);
        }
    }

    private void OnDestroy()
    {
        trace?.Dispose();
        visualTrace?.Dispose();
        queryTrace?.Dispose();
    }
}
