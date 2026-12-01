using System;
using System.IO;
using System.Linq;
using UnityEngine;
using UnityEditor.SceneManagement;
using Carousel.MotionMatching;

// Render stock Ch24 at the transforms recorded after the original Unity retargeter.
// The review camera tracks the root from the same position for every sampled frame.
public static class CarouselRender {
    [Serializable] class Frame { public int tick; public float x,z; public float[] skinPoints,skinRotations; }
    [Serializable] class Case { public string id; public float settle; public Key[] events; }
    [Serializable] class Key { public float t,right,fwd; }
    public static void Export() {
        EditorSceneManager.OpenScene("Assets/MotionMatching/Demo/Scenes/main.unity");
        var skin=UnityEngine.Object.FindFirstObjectByType<MMRuntimeRetargetingV1>();
        skin.SetTransforms();
        var joints=skin.retargetingMap.Where(m=>m.active).Select(m=>m.dstT).ToArray();
        var order=Enumerable.Range(0,joints.Length).OrderBy(i=>Depth(joints[i])).ToArray();
        var camera=new GameObject("Transition review camera").AddComponent<Camera>();
        camera.clearFlags=CameraClearFlags.SolidColor;
        camera.backgroundColor=new Color(.24f,.28f,.34f);
        camera.fieldOfView=27;camera.nearClipPlane=.1f;camera.farClipPlane=100;
        var render=new RenderTexture(384,480,24,RenderTextureFormat.ARGB32);
        camera.targetTexture=render;
        var image=new Texture2D(384,480,TextureFormat.RGB24,false);
        var local=Path.GetDirectoryName(Application.dataPath);
        var actual=Environment.GetEnvironmentVariable("CAROUSEL_ACTUAL_RENDER");
        var cases=String.IsNullOrEmpty(actual)?new[]{"turn180-full-run-W","turn90-full-run-W","circle-keys"}:
            Directory.GetDirectories(actual).Select(Path.GetFileName).ToArray();
        foreach(var scenario in cases){
            var directory=String.IsNullOrEmpty(actual)?Path.GetFullPath(Path.Combine(local,"../carousel-visual")):Path.Combine(actual,scenario,"pixels");
            Directory.CreateDirectory(directory);
            var trace=String.IsNullOrEmpty(actual)?Path.GetFullPath(Path.Combine(local,"../carousel-traces/"+scenario+".jsonl")):Path.Combine(actual,scenario,scenario+".jsonl");
            var rows=File.ReadAllLines(trace).Select(line=>JsonUtility.FromJson<Frame>(line)).ToArray();
            int start=scenario=="circle-keys"?103:125;
            if(!String.IsNullOrEmpty(actual)){
                var input=JsonUtility.FromJson<Case>(File.ReadAllText(Path.Combine(actual,scenario,"input","scenario.json")));
                var first=input.events.First(e=>e.right!=0 || e.fwd!=0);
                var edge=input.events.First(e=>(e.right!=0 || e.fwd!=0) && (e.right!=first.right || e.fwd!=first.fwd));
                start=Mathf.RoundToInt((input.settle+edge.t)/Time.fixedDeltaTime)-6;
            }
            var stride=String.IsNullOrEmpty(actual)?2:1;
            var count=String.IsNullOrEmpty(actual)?20:50;
            for(int i=0;i<count && start+i*stride<rows.Length;i++){
                var row=rows[start+i*stride];
                var root=new Vector3(row.x,0,row.z);
                if(row.skinPoints?.Length!=3*joints.Length || row.skinRotations?.Length!=4*joints.Length)
                    throw new InvalidDataException("Unity trace has no recorded Ch24 rig at tick "+row.tick);
                foreach(int j in order){
                    int p=3*j,q=4*j;
                    var position=root+new Vector3(row.skinPoints[p],row.skinPoints[p+1],row.skinPoints[p+2]);
                    var rotation=new Quaternion(row.skinRotations[q],row.skinRotations[q+1],row.skinRotations[q+2],row.skinRotations[q+3]);
                    joints[j].SetPositionAndRotation(position,rotation);
                }
                camera.transform.position=root+new Vector3(2.5f,1.15f,-3.6f);
                camera.transform.LookAt(root+Vector3.up*.92f);
                camera.Render();
                RenderTexture.active=render;
                image.ReadPixels(new Rect(0,0,384,480),0,0);image.Apply();
                File.WriteAllBytes(Path.Combine(directory,scenario+"-"+row.tick+".png"),image.EncodeToPNG());
            }
        }
        Debug.Log("CH24_NATIVE_RENDER_OK "+cases.Length+" cases");
    }
    private static int Depth(Transform joint) {
        int depth=0;
        while (joint.parent != null) { joint=joint.parent; depth++; }
        return depth;
    }
}
