using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using Kinema.MotionMatching;
using Kinema.MotionMatching.Samples;
using UnityEngine;
using UnityEngine.InputSystem;
using UnityEngine.InputSystem.LowLevel;

[DefaultExecutionOrder(-10000)]
public sealed class KinemaReplay : MonoBehaviour
{
    [Serializable] private sealed class Tape { public int fps; public float settle; public float duration; public Command[] events; }
    [Serializable] private sealed class Command { public float t; public float fwd; public float right; public bool walk; public bool sprint; }
    [Serializable] private sealed class Bone { public string name; public Vector3 p; public Quaternion q; }
    [Serializable] private sealed class Sample
    {
        public int tick;
        public Vector3 position, requested;
        public Quaternion rotation;
        public int frame, clip, contact;
        public float phase, forward, right;
        public Bone[] bones;
    }

    private Tape tape;
    private Keyboard keyboard;
    private MotionMatchingController controller;
    private LocomotionInputProvider input;
    private Transform[] joints;
    private StreamWriter trace;
    private string output;
    private bool screenshots;
    private int tick, eventIndex = -1, frames;
    private Command command = new Command();
    private readonly List<Key> pressed = new List<Key>(6);

    private static string Arg(string key)
    {
        var args = Environment.GetCommandLineArgs();
        var i = Array.IndexOf(args, key);
        return i >= 0 && i+1 < args.Length ? args[i+1] : null;
    }

    [RuntimeInitializeOnLoadMethod(RuntimeInitializeLoadType.AfterSceneLoad)]
    private static void Attach()
    {
        if (Arg("-kinemaReplay") != null) new GameObject("Kinema Replay").AddComponent<KinemaReplay>();
    }

    private void Start()
    {
        try
        {
            tape = JsonUtility.FromJson<Tape>(File.ReadAllText(Arg("-kinemaReplay")));
            if (tape.fps != 60 || tape.events == null || tape.events.Length == 0) throw new ArgumentException("Expected a 60 Hz tape");
            output = Arg("-kinemaOut") ?? throw new ArgumentException("Output path is required");
            Directory.CreateDirectory(output);
            screenshots = Environment.GetCommandLineArgs().Contains("-kinemaScreenshots");
            input = FindFirstObjectByType<LocomotionInputProvider>();
            controller = input ? input.GetComponent<MotionMatchingController>() : null;
            var animator = input ? input.GetComponentInChildren<Animator>() : null;
            if (!controller || !animator) throw new InvalidOperationException("Stock player is not present in the demo");
            if (Application.isBatchMode) animator.cullingMode = AnimatorCullingMode.AlwaysAnimate;
            joints = animator.GetComponentsInChildren<Transform>(true);
            trace = new StreamWriter(Path.Combine(output, "trace.jsonl"));
            frames = Mathf.RoundToInt((tape.settle+tape.duration)*tape.fps);
            QualitySettings.vSyncCount = 0;
            Application.targetFrameRate = tape.fps;
            Time.captureFramerate = tape.fps;
            InputSystem.settings.updateMode = InputSettings.UpdateMode.ProcessEventsManually;
            keyboard = InputSystem.AddDevice<Keyboard>();
        }
        catch (Exception error) { Debug.LogException(error); Application.Quit(1); }
    }

    private void Update()
    {
        if (trace == null || tick>=frames) return;
        var elapsed = tick/(float)tape.fps-tape.settle;
        while (eventIndex+1<tape.events.Length && tape.events[eventIndex+1].t<=elapsed+1e-5f)
            command = tape.events[++eventIndex];
        pressed.Clear();
        if (command.fwd>0) pressed.Add(Key.W);
        if (command.fwd<0) pressed.Add(Key.S);
        if (command.right>0) pressed.Add(Key.D);
        if (command.right<0) pressed.Add(Key.A);
        if (command.sprint) pressed.Add(Key.LeftShift);
        if (command.walk) pressed.Add(Key.LeftCtrl);
        InputSystem.QueueStateEvent(keyboard,new KeyboardState(pressed.ToArray()));
        InputSystem.Update();
    }

    private void LateUpdate()
    {
        if (trace == null) return;
        if (tick>=frames)
        {
            trace.Dispose(); trace = null;
            Debug.Log($"[KinemaReplay] recorded {tick} frames and {joints.Length} transforms");
            Application.Quit(0);
            return;
        }
        var root = controller.transform;
        var row = new Sample {tick=tick, position=root.position, rotation=root.rotation,
            requested=input.DesiredVelocity, frame=controller.CurrentFrame, clip=controller.CurrentClipIndex,
            phase=controller.CurrentClipTime, contact=controller.CurrentContacts, forward=command.fwd, right=command.right,
            bones=joints.Select(joint=>new Bone{name=joint.name,p=joint.position,q=joint.rotation}).ToArray()};
        trace.WriteLine(JsonUtility.ToJson(row));
        if (screenshots && tick>=138 && tick<=192 && tick%6==0)
            ScreenCapture.CaptureScreenshot(Path.Combine(output,$"tick-{tick:D4}.png"));
        tick++;
    }

    private void OnDestroy() { trace?.Dispose(); }
}
