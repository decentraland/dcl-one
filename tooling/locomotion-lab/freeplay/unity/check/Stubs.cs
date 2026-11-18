// Stand-ins for the parts of the recorder's assembly the compiled files reference; copied from
// the worktree at the PR head (bb3d9496b8 feat: jump key in the locomotion recorder), not tested here.
using UnityEngine;

namespace DCL.CharacterMotion.Components
{
    public enum MovementKind : byte { Idle = 0, Walk = 1, Jog = 2, Run = 3 }

    public enum GlideStateValue { PropClosed, OpeningProp, Gliding, ClosingProp }
}

namespace DCL.CharacterMotion.LocomotionRecorder
{
    public enum LocomotionInputSeam { Keyboard, Component }

    public readonly struct LocomotionTraceSummary
    {
        public readonly string Path;
        public readonly string Scenario;
        public readonly int Repeat;
        public readonly int Frames;
        public readonly int Dropped;
        public readonly int InputMismatchFrames;

        public LocomotionTraceSummary(string path, string scenario, int repeat, int frames, int dropped, int inputMismatchFrames)
        {
            Path = path; Scenario = scenario; Repeat = repeat; Frames = frames; Dropped = dropped; InputMismatchFrames = inputMismatchFrames;
        }
    }

    public static class LocomotionSuiteSystem
    {
        internal static float Yaw(Vector3 forward)
        {
            float yaw = Mathf.Atan2(forward.x, forward.z) * Mathf.Rad2Deg;
            return yaw <= -180f ? yaw + 360f : yaw;
        }
    }

    public static class LocomotionRecorderOptions
    {
        internal static bool TryParseSpawn(string? raw, out Vector3? spawn, out float? yaw)
        {
            spawn = null; yaw = null;
            if (string.IsNullOrWhiteSpace(raw)) return false;
            string[] parts = raw.Split(',');
            if (parts.Length is not (3 or 4)) return false;
            var values = new float[parts.Length];
            for (var i = 0; i < parts.Length; i++)
                if (!float.TryParse(parts[i], System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out values[i])) return false;
            spawn = new Vector3(values[0], values[1], values[2]);
            if (parts.Length == 4) yaw = values[3];
            return true;
        }
    }
}
