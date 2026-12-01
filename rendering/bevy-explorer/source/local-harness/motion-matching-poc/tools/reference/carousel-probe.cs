using System;
using System.IO;
using System.Linq;
using System.Reflection;
using UnityEngine;
using UnityEditor.SceneManagement;
using Carousel.MotionMatching;

public static class CarouselProbe {
    static MMRuntimeRetargetingV1 skin;
    static Transform[] animated;
    [Serializable] class Meta {
        public int frames, dimensions;
        public float fixedDt;
        public string[] names;
        public int[] parents, start, stop;
        public float[] mean, scale, weights, rest;
        public int[] moving;
    }
    [Serializable] class Scenario { public string id; public float settle, duration, camera_yaw; public Event[] events; }
    [Serializable] class Event { public float t, right, fwd, cameraYaw; public bool setCameraYaw; }
    [Serializable] class Sample {
        public int tick, frame;
        public float x, z, yaw, vx, vz, horizontal, vertical;
        public bool search;
        public float[] points, rotations, path, spring, skinPoints, skinRotations;
    }
    const BindingFlags Hidden = BindingFlags.Instance | BindingFlags.NonPublic;
    static void WriteJoint(BinaryWriter writer, Quaternion q) {
        foreach (var v in new [] {q.x,q.y,q.z,q.w}) writer.Write((short)Mathf.RoundToInt(Mathf.Clamp(v,-1,1)*32767));
    }
    static void Bank(MMDatabase db, string dir) {
        var moving = Enumerable.Range(1, db.nBones-1).Where(i => Enumerable.Range(1, db.nFrames-1)
                    .Any(f => (db.bonePositions[f,i]-db.bonePositions[0,i]).sqrMagnitude > 1e-12f)).ToArray();
        var meta = new Meta {frames=db.nFrames, dimensions=db.nFeatures, fixedDt=Time.fixedDeltaTime, names=db.boneNames.ToArray(),
            parents=db.boneParents, start=db.rangeStart,stop=db.rangeStop,mean=db.featuresMean,scale=db.featuresScale,
            weights=db.dynamicWeights,moving=moving,rest=new float[3*db.nBones]};
        for(int j=0;j<db.nBones;j++) for(int k=0;k<3;k++) meta.rest[j*3+k]=db.bonePositions[0,j][k];
        File.WriteAllText(Path.Combine(dir,"meta.json"),JsonUtility.ToJson(meta));
        using(var features=new BinaryWriter(File.Create(Path.Combine(dir,"features.bin"))))
        using(var poses=new BinaryWriter(File.Create(Path.Combine(dir,"poses.bin")))) {
            for(int f=0;f<db.nFrames;f++) {
                for(int i=0;i<db.nFeatures;i++) features.Write(db.features[f,i]);
                foreach(int j in moving) for (int k=0;k<3;k++) poses.Write(db.bonePositions[f,j][k]);
                for(int j=1;j<db.nBones;j++) WriteJoint(poses,db.boneRotations[f,j]);
            }
        }
    }
    static float Axis(float v,float target,float dt) {
        if(v*target<0) v=0;
        return Mathf.MoveTowards(v,target,3*dt);
    }
    static void Replay(LocomotionController c, Scenario s,string dir) {
        var db=c.mm.database;
        c.frameIdx=c.settings.startFrameIdx;
        c.poseState=new PoseState(db.nBones,db.boneParents);
        c.poseState.SetState(db,0);
        c.poseState.simulationRotation=Quaternion.AngleAxis(s.camera_yaw,Vector3.up);
        c.poseState.useInterpolation=c.settings.useInterpolation;
        c.poseState.maxDegreesPerSecond=c.settings.maxDegreesPerSecond;
        typeof(LocomotionController).GetField("forceSearchTimer",Hidden).SetValue(c,c.settings.forceSearchTime);
        c.cameraController.yaw=s.camera_yaw;
        CarouselReplayInputs.horizontal=CarouselReplayInputs.vertical=0;
        int eventIndex=-1;
        float dt=Time.fixedDeltaTime;
        bool groundMotion=Environment.GetEnvironmentVariable("CAROUSEL_GROUND_MOTION")=="1";
        int ticks=groundMotion
            ? Mathf.RoundToInt(s.duration/dt)+Mathf.RoundToInt(s.settle/dt)
            : Mathf.CeilToInt((s.duration+s.settle)/dt-0.0001f);
        var field=typeof(LocomotionController).GetField("trajectoryPos",Hidden);
        using(var w=new StreamWriter(Path.Combine(dir,s.id+".jsonl"))) {
            for(int tick=0;tick<ticks;tick++) {
                float t=tick*dt-s.settle;
                while(eventIndex+1<s.events.Length && (groundMotion
                    ? Mathf.RoundToInt(s.events[eventIndex+1].t/dt)<=tick-Mathf.RoundToInt(s.settle/dt)
                    : s.events[eventIndex+1].t<=t+.00001f)) eventIndex++;
                var e=eventIndex<0 ? new Event() : s.events[eventIndex];
                if(e.setCameraYaw)c.cameraController.yaw=e.cameraYaw;
                CarouselReplayInputs.horizontal=Axis(CarouselReplayInputs.horizontal,e.right,dt);
                CarouselReplayInputs.vertical=Axis(CarouselReplayInputs.vertical,e.fwd,dt);
                c.Step(dt);
                c.SetPose();
                var p=c.poseState;
                var sample=new Sample{tick=tick,frame=c.frameIdx,x=p.simulationPosition.x,z=p.simulationPosition.z,
                    yaw=p.simulationRotation.eulerAngles.y, vx=p.simulationVelocity.x,vz=p.simulationVelocity.z,
                    horizontal=CarouselReplayInputs.horizontal,vertical=CarouselReplayInputs.vertical,search=c.prediction};
                if(groundMotion) {
                    w.WriteLine(JsonUtility.ToJson(sample));
                    continue;
                }
                sample.points=new float[db.nBones*3];
                sample.rotations=new float[db.nBones*4];
                sample.path=new float[12];
                // Source scene maps the local bone transforms to its rig. Gather their hierarchy FK.
                var positions=new Vector3[db.nBones];
                var rotations=new Quaternion[db.nBones];
                for(int j=0;j<db.nBones;j++) {
                    int parent=db.boneParents[j];
                    positions[j]=parent<0?p.bonePositions[j]:positions[parent]+rotations[parent]*p.bonePositions[j];
                    rotations[j]=parent<0?p.boneRotations[j]:rotations[parent]*p.boneRotations[j];
                    for(int k=0;k<3;k++) sample.points[3*j+k]=positions[j][k];
                    for(int k=0;k<4;k++) sample.rotations[4*j+k]=rotations[j][k];
                }
                skin.UpdatePose();
                sample.skinPoints=new float[3*animated.Length];sample.skinRotations=new float[4*animated.Length];
                for(int j=0;j<animated.Length;j++) {
                    var b=animated[j]; var relative=b.position-p.simulationPosition;
                    for(int k=0;k<3;k++)sample.skinPoints[3*j+k]=relative[k];
                    for(int k=0;k<4;k++)sample.skinRotations[4*j+k]=b.rotation[k];
                }
                var desired=(Vector3)typeof(LocomotionController).GetField("desiredVelocity",Hidden).GetValue(c);
                var inverse=Quaternion.Inverse(p.simulationRotation);
                var direction=desired.normalized;
                float radians=Mathf.Atan2(direction.x,direction.z), deg=Mathf.Rad2Deg*radians;
                sample.spring=new [] {p.simulationRotation.y,p.simulationRotation.w,p.simulationAV.y,c.desiredRotation.y,c.desiredRotation.w,desired.x,desired.z,inverse.y,inverse.w,direction.x,direction.z,radians,deg,Mathf.Sin(deg*Mathf.Deg2Rad*.5f),Mathf.Cos(deg*Mathf.Deg2Rad*.5f)};
                var path=(System.Collections.Generic.List<Vector3>)field.GetValue(c);
                for(int j=0;j<4;j++) for(int k=0;k<3;k++) sample.path[j*3+k]=path[j][k];
                w.WriteLine(JsonUtility.ToJson(sample));
            }
        }
    }
    static void Run(bool exportBank) {
        if(exportBank)CarouselSkin.Export();
        EditorSceneManager.OpenScene("Assets/MotionMatching/Demo/Scenes/main.unity");
        var c=UnityEngine.Object.FindFirstObjectByType<LocomotionController>();
        if(c==null || c.GetType()!=typeof(LocomotionController)) throw new Exception("Expected stock main LocomotionController");
        typeof(LocomotionController).GetMethod("Start",Hidden).Invoke(c,null);
        var dir=Environment.GetEnvironmentVariable("CAROUSEL_DATA");
        skin=UnityEngine.Object.FindFirstObjectByType<MMRuntimeRetargetingV1>();
        skin.SetTransforms();
        animated=skin.retargetingMap.Where(m=>m.active).Select(m=>m.dstT).ToArray();
        if(exportBank){
            File.WriteAllLines(Path.Combine(dir,"skin-trace-order.txt"),animated.Select(t=>t.name));
            Bank(c.mm.database,dir);
        }
        var files=Directory.GetFiles(Environment.GetEnvironmentVariable("CAROUSEL_SCENARIOS"),"*.json");
        if(files.Length==0) throw new Exception("No LOCOMOTION fixtures");
        foreach(var file in files) Replay(c,JsonUtility.FromJson<Scenario>(File.ReadAllText(file)),Environment.GetEnvironmentVariable("CAROUSEL_TRACES"));
        Debug.Log("CAROUSEL_NATIVE_OK: "+files.Length+" scenarios");
    }
    public static void Export() { Run(true); }
    public static void Record() { Run(false); }
}
