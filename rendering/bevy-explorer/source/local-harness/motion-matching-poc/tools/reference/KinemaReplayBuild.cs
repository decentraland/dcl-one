using System;
using System.IO;
using System.Linq;
using Kinema.MotionMatching.Samples.Editor;
using UnityEditor;
using UnityEngine;

public static class KinemaReplayBuild
{
    public static void Build()
    {
        try
        {
            DemoSceneTool.BuildFromCommandLine();
            var scene = Directory.GetFiles("Assets", "KinemaTestScene.unity", SearchOption.AllDirectories).Single().Replace('\\','/');
            var args = Environment.GetCommandLineArgs();
            var index = Array.IndexOf(args,"-kinemaBuildOut");
            if (index<0 || index+1>=args.Length) throw new ArgumentException("Pass an output folder");
            var urp = AssetDatabase.LoadMainAssetAtPath("Assets/Settings/UniversalRenderPipelineGlobalSettings.asset");
            if (urp) {EditorUtility.SetDirty(urp); AssetDatabase.SaveAssets();}
            var report=BuildPipeline.BuildPlayer(new BuildPlayerOptions{scenes=new[]{scene},
                locationPathName=Path.Combine(args[index+1],"KinemaDemo.exe"),target=BuildTarget.StandaloneWindows64});
            var ok=report.summary.result==UnityEditor.Build.Reporting.BuildResult.Succeeded;
            Debug.Log("[KinemaReplayBuild] "+report.summary.result);
            EditorApplication.Exit(ok?0:1);
        }
        catch (Exception error) {Debug.LogException(error); EditorApplication.Exit(1);}
    }
}
