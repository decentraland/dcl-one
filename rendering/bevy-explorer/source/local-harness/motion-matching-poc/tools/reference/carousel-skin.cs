using System;
using System.IO;
using System.Linq;
using System.Collections.Generic;
using UnityEngine;
using UnityEditor.SceneManagement;
using Carousel.MotionMatching;

public static class CarouselSkin {
    [Serializable] class Bone {
        public string name; public int parent, source=-1; public float[] point, rotation, correction;
    }
    [Serializable] class Surface { public int vertices; public int[] triangles, joints; }
    [Serializable] class Layout { public Bone[] bones; public Surface[] meshes; }
    static float[] V(Vector3 v) => new[]{v.x,v.y,v.z};
    static float[] Q(Quaternion q) => new[]{q.x,q.y,q.z,q.w};
    static void Vec(BinaryWriter w,Vector3 p){w.Write(p.x);w.Write(p.y);w.Write(p.z);}
    public static void Export(){
        EditorSceneManager.OpenScene("Assets/MotionMatching/Demo/Scenes/main.unity");
        var r=UnityEngine.Object.FindFirstObjectByType<MMRuntimeRetargetingV1>();
        r.SetTransforms();
        var renderers=r.GetComponentsInChildren<SkinnedMeshRenderer>();
        var bones=new List<Transform>{r.transform};
        foreach(var renderer in renderers)foreach(var joint in renderer.bones){
            var chain=new Stack<Transform>();
            for(var p=joint;!bones.Contains(p);p=p.parent)chain.Push(p);
            while(chain.Count>0)bones.Add(chain.Pop());
        }
        var list=bones.Select(t=>{
            var m=r.retargetingMap.Find(x=>x.active && x.dstT==t);
            return new Bone{name=t.name,parent=bones.IndexOf(t.parent),source=m==null?-1:(int)m.src,
                correction=Q(m==null?Quaternion.identity:r.RetargetRotation(Quaternion.identity,m)),
                point=V(t.position), rotation=Q(t.rotation)};
        }).ToArray();
        var meshes=new List<Surface>();
        var dir=Environment.GetEnvironmentVariable("CAROUSEL_DATA");
        using(var w=new BinaryWriter(File.Create(Path.Combine(dir,"skin.raw")))){
            foreach(var renderer in renderers){
                var mesh=renderer.sharedMesh;
                var world=renderer.localToWorldMatrix;
                var pos=mesh.vertices; var normals=mesh.normals; var uv=mesh.uv; var weights=mesh.boneWeights;
                foreach(var p in pos)Vec(w,world.MultiplyPoint3x4(p));
                foreach(var n in normals)Vec(w,world.inverse.transpose.MultiplyVector(n).normalized);
                foreach(var t in uv){w.Write(t.x);w.Write(t.y);}
                foreach(var b in weights){
                    w.Write((ushort)b.boneIndex0);w.Write((ushort)b.boneIndex1);w.Write((ushort)b.boneIndex2);w.Write((ushort)b.boneIndex3);
                }
                foreach(var b in weights){w.Write(b.weight0);w.Write(b.weight1);w.Write(b.weight2);w.Write(b.weight3);}
                var counts=new int[mesh.subMeshCount];
                for(int j=0;j<counts.Length;j++){
                    var tri=mesh.GetTriangles(j);counts[j]=tri.Length;
                    foreach(var index in tri)w.Write(index);
                }
                var skin=renderer.bones;
                for(int j=0;j<skin.Length;j++){
                    var unscaled=Matrix4x4.TRS(skin[j].position,skin[j].rotation,Vector3.one);
                    var inv=unscaled.inverse*skin[j].localToWorldMatrix*mesh.bindposes[j]*world.inverse;
                    for(int col=0;col<4;col++)for(int row=0;row<4;row++)w.Write(inv[row,col]);
                }
                meshes.Add(new Surface{vertices=pos.Length,triangles=counts,joints=skin.Select(b=>bones.IndexOf(b)).ToArray()});
            }
        }
        File.WriteAllText(Path.Combine(dir,"skin-layout.json"),JsonUtility.ToJson(new Layout{bones=list,meshes=meshes.ToArray()}));
        Debug.Log("CH24_SKIN_OK "+bones.Count+" bones "+meshes.Count+" renderers");
    }
}
