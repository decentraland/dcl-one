import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {spawnSync} from 'node:child_process'
import {mkdir,readFile,writeFile} from 'node:fs/promises'
import {join,resolve} from 'node:path'
import {lateralReversals} from './lateral-reversals.mjs'
import {analysisBank} from './capture-bank.mjs'
import {nominalInput,nativeReplay} from './cpp-oracle.mjs'
const local=resolve(import.meta.dirname,'../../.local')
const build=join(local,'cpp-native-visual')
await mkdir(build,{recursive:true})
const [command,mode,...paths]=process.argv.slice(2)
assert(['simple','classic'].includes(mode))
const dirs={simple:'delfem-mm-upstream/Source',classic:'holden-upstream'}
const original=join(local,dirs[mode])
function change(src,anchor,replacement){
  assert.equal(src.split(anchor).length,2,'Unexpected original source around '+anchor)
  return src.replace(anchor,replacement)
}
if(command==='prepare'){
  let src=(await readFile(join(original,mode==='simple'?'main.cpp':'controller.cpp'),'utf8')).replaceAll('\r\n','\n')
  const preamble=`
#include <cstdio>
#include <cstdlib>
#include <fstream>
#include <iomanip>
#include <string>
#include <vector>
struct CaptureInput { float x,z,gait; int strafe; float camera; int capture; };
static std::vector<CaptureInput> capture_inputs;
static int capture_tick=0;
static std::string capture_folder;
static std::ofstream capture_frames;
static std::ofstream capture_rig;
static void capture_open() {
    std::ifstream stream(std::getenv("MM_CPP_VISUAL_INPUT"));
    CaptureInput key;
    while(stream>>key.x>>key.z>>key.gait>>key.strafe>>key.camera>>key.capture)capture_inputs.push_back(key);
    if(capture_inputs.empty())std::exit(2);
    capture_folder=std::getenv("MM_CPP_VISUAL_OUTPUT");
    capture_frames.open(capture_folder+"/selections.txt");
    if(std::getenv("MM_CPP_VISUAL_RIG")) {
        capture_rig.open(capture_folder+"/rig.txt");
        capture_rig << std::setprecision(10);
    }
}
`
  if(mode==='simple'){
    // Keep native database loading, Tick, inertialization, renderer and camera updates.
    // The upstream self-test already has a hidden, fixed-time GLFW render loop.
    src=change(src,'    LoadDatabase(argc, argv);','    capture_open();\n    const bool record_motion_only = std::getenv("MM_CPP_VISUAL_MOTION_ONLY") != nullptr;\n    LoadDatabase(argc, argv);')
    src=change(src,'    cam.SnapToActive();','    cam.SetMode(OrbitCamera::Mode::Follow); cam.follow.yaw=capture_inputs.front().camera;\n    cam.follow.distance=410.f; cam.follow.pitch=.24f; show_ui=false;\n    cam.SnapToActive();')
    src=change(src,'      Render();\n      DrawUI();\n\n      ImGui::Render();\n      ImGui_ImplOpenGL2_RenderDrawData(ImGui::GetDrawData());',
      '      if (record_motion_only) {\n        ImGui::EndFrame();\n      } else {\n        Render();\n        DrawUI();\n        ImGui::Render();\n        ImGui_ImplOpenGL2_RenderDrawData(ImGui::GetDrawData());\n      }')
    src=change(src,'      glfwSwapBuffers(window_);\n      UpdateKeyHistory();',
      '      if (!record_motion_only) glfwSwapBuffers(window_);\n      UpdateKeyHistory();')
    const a=src.indexOf('  void SelftestBeforeTick()'),b=src.indexOf('  void SelftestEditor()',a)
    assert(a>0 && b>a)
    src=src.slice(0,a)+`
  void SelftestBeforeTick() {
      const auto& k=capture_inputs[capture_tick];
      st_.input.mx=k.x; st_.input.my=k.z; st_.input.run=k.gait; st_.input.strafe=k.strafe!=0;
  }
  void SelftestAfterTick() {
      capture_frames << player.frame << "\\n";
      if(capture_rig.is_open()) {
          capture_rig << player.frame << ' ' << player.pos_x << ' ' << player.pos_z << ' ' << player.yaw;
          for(const auto& bone : player.bones) {
              const auto p=bone.RootPosition();
              const auto* m=bone.affmat3Global;
              const double matrix[9]={m[0],m[1],m[2],m[4],m[5],m[6],m[8],m[9],m[10]};
              double q[4];
              delfem2::Quat_Mat3(q,matrix);
              capture_rig << ' ' << p[0] << ' ' << p[1] << ' ' << p[2];
              for(double v:q) capture_rig << ' ' << v;
          }
          capture_rig << "\\n";
      }
      if(capture_inputs[capture_tick].capture) st_.screenshot=std::to_string(capture_tick);
      if(++capture_tick==static_cast<int>(capture_inputs.size()))st_.done=true;
  }
`+src.slice(b)
    src=change(src,'    float fx, fz, rx, rz;\n    cam.GroundBasis(fx, fz, rx, rz);\n    const float speed =',`    float fx, fz, rx, rz;
    cam.GroundBasis(fx, fz, rx, rz);
    const float capture_yaw=capture_inputs[capture_tick].camera;
    fx=-std::sin(capture_yaw); fz=-std::cos(capture_yaw); rx=-fz; rz=fx;
    const float speed =`)
  }else{
    src=change(src,'    InitWindow(screen_width, screen_height,','    capture_open();\n    const bool record_motion_only = std::getenv("MM_CPP_VISUAL_MOTION_ONLY") != nullptr;\n    SetConfigFlags(FLAG_WINDOW_HIDDEN);\n    InitWindow(screen_width, screen_height,')
    src=change(src,'    SetTargetFPS(60);','    SetTargetFPS(0);')
    src=change(src,'    bool lmm_enabled = false;','    bool lmm_enabled = std::getenv("MM_CPP_VISUAL_LEARNED") != nullptr;')
    src=change(src,'    obstacles_scales(2) = vec3(2.0f, 1.0f, 2.0f);',`    obstacles_scales(2) = vec3(2.0f, 1.0f, 2.0f);
    if(std::getenv("MM_CPP_VISUAL_FLAT")) {
        obstacles_positions.resize(0);
        obstacles_scales.resize(0);
    }`)
    src=change(src,'        vec3 gamepadstick_left = gamepad_get_stick(GAMEPAD_STICK_LEFT);',`        const auto& key=capture_inputs[capture_tick];
        camera_azimuth=key.camera;
        vec3 gamepadstick_left(key.x,0,-key.z);`)
    src=change(src,'        vec3 gamepadstick_right = gamepad_get_stick(GAMEPAD_STICK_RIGHT);','        vec3 gamepadstick_right(0,0,0);')
    src=change(src,'IsGamepadButtonDown(GAMEPAD_PLAYER, GAMEPAD_BUTTON_RIGHT_FACE_DOWN) ? 1.0f : 0.0f,',
      'capture_inputs[capture_tick].gait,')
    src=change(src,'bool desired_strafe = desired_strafe_update();','bool desired_strafe = capture_inputs[capture_tick].strafe != 0;')
    src=change(src,'    while (!WindowShouldClose())','    while (!WindowShouldClose() && capture_tick<int(capture_inputs.size()))')
    // The complete original controller already ran at this point. Skipping draws
    // makes long owner tapes independent of the monitor's refresh rate.
    src=change(src,'        BeginDrawing();','        if (!record_motion_only) {\n        BeginDrawing();')
    src=change(src,'        EndDrawing();',`        EndDrawing();
        }
        capture_frames << frame_index << "\\n";
        if(capture_rig.is_open()){
            const vec3 forward=quat_mul_vec3(simulation_rotation,vec3(0,0,1));
            capture_rig << frame_index << ' ' << simulation_position.x << ' '
                        << simulation_position.z << ' ' << atan2f(forward.x,forward.z);
            for(int i=0;!record_motion_only && i<db.nbones();++i){
                const vec3 p=global_bone_positions(i);
                const quat q=global_bone_rotations(i);
                capture_rig << ' ' << p.x << ' ' << p.y << ' ' << p.z << ' '
                            << q.x << ' ' << q.y << ' ' << q.z << ' ' << q.w;
            }
            capture_rig << "\\n";
        }
        if(capture_inputs[capture_tick].capture){
            Image pixels=LoadImageFromScreen();
            ExportImage(pixels,(capture_folder+"/"+std::to_string(capture_tick)+".png").c_str());
            UnloadImage(pixels);
        }
        ++capture_tick;`)
    src=change(src,'    database_save_matching_features(db, "./resources/features.bin");','')
  }
  await writeFile(join(build,mode+'-view.cpp'),preamble+src)
}else if(command==='run'){
  for(const path of paths){
    let events,warmup,scenario,renderTicks,oracleHashes
    if(path.endsWith('.jsonl')){
      const [header,...rows]=(await readFile(path,'utf8')).trim().split(/\r?\n/).map(JSON.parse)
      scenario=header.scenario
      const nativeFixture=JSON.parse((await analysisBank(header,mode)).native)
      assert.equal(nativeFixture.scenario,scenario)
      oracleHashes=nativeFixture.hashes
      const inputs=JSON.parse(await readFile(path.replace(/\.jsonl$/,'.worker.json')))
      warmup=Math.round(header.extra.settle*60)
      events=Array.from({length:warmup},()=>[0,0,0,0,inputs[0][7]])
      for(const p of inputs){
        assert.equal(events.length-warmup+p[2],p[1])
        for(let i=0;i<p[2];i++)events.push(p.slice(3,8))
      }
      let packet=-1
      const frames=rows.filter(row=>row.type==='frame')
      const circle=scenario==='circle-camera'
      const reversed=frames.find(row=>circle ? row.yaw_camera>1 : row.in.fwd<0 || row.in.right<0)
      assert(reversed,'No turn in the render trace')
      renderTicks=[]
      for(const frame of frames){
        const put=frame.extra.stage?.reply?.relay?.b_put
        if(put!==undefined)while(packet+1<inputs.length && inputs[packet+1][0]<put+1)packet++
        if(frame.t>=reversed.t-.15 && frame.t<=reversed.t+(circle?2.5:.9))renderTicks.push({
          i:frame.i,t:frame.t,tick:warmup-1+(packet<0?0:inputs[packet][1]),edge:reversed.t})
      }
    }else{
      const config=lateralReversals.find(s=>s.id===path)??JSON.parse(await readFile(path))
      scenario=config.id
      ;({events,warmup}=nominalInput(mode,config))
    }
    const edge=events.findIndex((e,i)=>i>=warmup && (scenario==='circle-camera' ?
      Math.abs(e[4]-events[warmup][4])>.02 : e[0]<0 || e[1]<0))
    assert(edge>=warmup,'No input reversal')
    const hash=createHash('sha256').update(JSON.stringify(events)).digest('hex')
    const dir=join(build,mode,scenario+'-'+hash.slice(0,12))
    const wanted=new Set(renderTicks?.map(r=>r.tick))
    await mkdir(dir,{recursive:true})
    const input=join(dir,'inputs.txt')
    await writeFile(input,events.map((e,i)=>[...e,Number(wanted.has(i) || (i>=edge-10 && i<=edge+55 && (i-edge)%2===0))].join(' ')).join('\n'))
    const run=spawnSync(join(build,mode+'-view.exe'),mode==='simple'?['--selftest',dir]:[],{
      cwd:mode==='simple'?original:join(local,dirs.classic),windowsHide:true,encoding:'utf8',maxBuffer:12*1024*1024,
      env:{...process.env,MM_CPP_VISUAL_INPUT:input,MM_CPP_VISUAL_OUTPUT:dir}})
    await writeFile(join(dir,'native-render.log'),run.stdout+'\n'+run.stderr)
    assert.equal(run.status,0,run.error?.message??run.stderr)
    const selected=(await readFile(join(dir,'selections.txt'),'utf8')).trim().split(/\s+/).map(Number)
    const native=await nativeReplay(mode,events,oracleHashes)
    assert.equal(selected.length,native.length)
    const mismatch=selected.findIndex((pose,i)=>pose!==native[i].ref.frame)
    const report={mode,scenario,edge,warmup,ticks:events.length,input:path,inputSha256:hash,dir,
      allSelectionsMatch:mismatch<0,firstDifference:mismatch,
      renderTicks:renderTicks?.map(r=>({...r,frame:selected[r.tick]}))}
    await writeFile(join(dir,'capture.json'),JSON.stringify(report,null,2))
    if(renderTicks)await writeFile(path.replace(/\.jsonl$/,'.native-render.json'),JSON.stringify(report,null,2))
    assert.equal(mismatch,-1,'Original rendered app and C++ oracle differ at tick '+mismatch)
    console.log(mode,scenario,selected.length+' matching native frames',dir)
  }
}else throw Error('Use prepare or run')
