// Plays the converted free-play scenarios (scenarios/free-*.json, made by convert.mjs) through the
// real LocomotionScenario and compares every recorded Bevy frame: the camera yaw the recorder
// would hold (CameraYawAt) against the frame's extra.cam.yaw, and the keys it would press
// (SampleAt) against the frame's consumed keys. Pairs: scenarios/free-<run>.json with
// ../../night/feel/out/<run>/play.jsonl (paths from freeplay/unity).
using DCL.CharacterMotion.LocomotionRecorder;
using Newtonsoft.Json.Linq;
using NUnit.Framework;
using System;
using System.IO;
using UnityEngine;

public class RealTracks
{
    private static readonly string HERE = Path.GetFullPath(Path.Combine(TestContext.CurrentContext.TestDirectory, "../../../.."));

    [TestCase("r3s1")]
    [TestCase("r3s1b")]
    [TestCase("r3s2")]
    public void ReplayTheRecordedCameraAndKeys(string run)
    {
        string scenarioPath = Path.Combine(HERE, "scenarios", $"free-{run}.json");
        string tracePath = Path.Combine(HERE, "..", "..", "night", "feel", "out", run, "play.jsonl");
        LocomotionScenario scenario = LocomotionScenario.LoadSuite(scenarioPath)[0];
        Assert.That(scenario.HasCameraTrack, Is.True);

        float worstYaw = 0f;
        var frames = 0;
        var keyMismatches = 0;

        foreach (string line in File.ReadLines(tracePath))
        {
            JObject o = JObject.Parse(line);
            if ((string?)o["type"] != "frame") continue;
            frames++;
            var t = (float)(double)o["t"]!;
            var camYaw = (float)(double)o["extra"]!["cam"]!["yaw"]!;
            worstYaw = Math.Max(worstYaw, Math.Abs(Mathf.DeltaAngle(scenario.CameraYawAt(t), camYaw)));

            JToken input = o["in"]!;
            LocomotionInputStep step = scenario.SampleAt(t);
            int Sign(double v) => v > 0.5 ? 1 : v < -0.5 ? -1 : 0;
            if (step.Fwd != Sign((double)input["fwd"]!) || step.Right != Sign((double)input["right"]!) || step.Walk != (bool)input["walk"]!
                || step.Sprint != (bool)input["sprint"]! || step.Jump != (bool)input["jump"]!)
                keyMismatches++;
        }

        TestContext.Out.WriteLine($"{run}: {frames} frames, {scenario.CameraTrack.Count} camera samples, worst yaw {worstYaw:0.0000} deg, key mismatches {keyMismatches}");
        Assert.That(worstYaw, Is.LessThan(0.06f));
        Assert.That(keyMismatches, Is.EqualTo(0));
    }

    [Test]
    public void LoadTheResyncSegmentsAsOneSuite()
    {
        // diverge/segments.mjs output for r3s1 (--seg 20): every segment parses, carries its track and starts at t = 0
        var suite = LocomotionScenario.LoadSuite(Path.Combine(HERE, "..", "diverge", "test", "seg-r3s1"));
        Assert.That(suite.Count, Is.GreaterThan(1));
        foreach (LocomotionScenario s in suite)
        {
            Assert.That(s.HasCameraTrack, Is.True);
            Assert.That(s.CameraTrack[0].T, Is.EqualTo(0f));
            Assert.That(s.CameraYawAt(0f), Is.EqualTo(s.CameraYaw).Within(1e-3f));
        }
        TestContext.Out.WriteLine($"seg-r3s1: {suite.Count} segments");
    }
}
