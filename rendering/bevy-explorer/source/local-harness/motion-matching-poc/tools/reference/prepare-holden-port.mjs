import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'

const [source, out] = process.argv.slice(2).map(path => resolve(path))
if (!out) throw Error('Pass the Holden checkout and build directory')
const controller = (await readFile(resolve(source,'controller.cpp'),'utf8')).replaceAll('\r\n','\n')
function section(start,end,from=0) {
  const a=controller.indexOf(start,from), b=controller.indexOf(end,a)
  if (a<0 || b<a) throw Error('Unexpected Holden source layout at '+start)
  return controller.slice(a,b)
}
const headers = section('#include "common.h"','//--------------------------------------')
const routines = section('float orbit_camera_update_azimuth(', 'void draw_axis(')
  .replace(/float orbit_camera_update_distance\([\s\S]*?(?=void desired_gait_update\()/,'')
  .replace('IsGamepadButtonDown(GAMEPAD_PLAYER, GAMEPAD_BUTTON_RIGHT_FACE_DOWN) ? 1.0f : 0.0f','input_walk')
  +section('vec3 adjust_character_position(', 'void update_callback(')
const main=controller.indexOf('int main(void)')
// Scene collisions are handled by Explorer. Keep the solver, with an empty list on the flat parity track.
const init=section('    database db;', '    auto update_func =',main)
  .replace('    database db;','    static database db;')
  .replace('    database_load(db, "./resources/database.bin");','    if (db.nbones() == 0) database_load(db, "./resources/database.bin");')
  .replace('    database_build_matching_features(', '    if (db.features.rows == 0) database_build_matching_features(')
  .replace('    database_save_matching_features(db, "./resources/features.bin");','')
  .replace('    bool lmm_enabled = false;','    bool lmm_enabled = input_learned;')
  .replace('    nnet decompressor, stepper, projector;', '    static nnet decompressor, stepper, projector;')
  .replaceAll(/nnet_load\((\w+),/g, 'if (lmm_enabled && $1.weights.empty()) nnet_load($1,')
  .replaceAll(/(\w+_evaluation\.resize\(\w+\);)/g,'if (lmm_enabled) $1')
const update=section('        // Get gamepad stick states', '        // Update camera',main)
  .replace('gamepad_get_stick(GAMEPAD_STICK_LEFT)','vec3(input_x, 0, -input_z)')
  .replace('gamepad_get_stick(GAMEPAD_STICK_RIGHT)','vec3()')
  .replace('desired_strafe_update()', 'input_strafe')
// Preserve the Win64 reference demo's float rounding in the SDK runtime.
// Sub-ULP differences in cosf change the winner when two pose costs nearly tie.
const floatMath = await readFile(new URL('./holden-float-math.h',import.meta.url),'utf8')
const cpp=floatMath+'\n'+headers+`
namespace {
float input_x, input_z, input_walk, camera_azimuth;
bool input_strafe, input_learned;
float options[] = {.27f,.27f,4.f,1.75f,.1f,1.f,1.f,1.f};
float result[7+23*3];
float rotations[23*4];
float debug[12];
int parents[23];
`+routines+`
std::function<void()> update;
void make_stepper() {
    array1d<vec3> obstacles_positions, obstacles_scales;
`+init+`
    for (int i=0;i<23;++i) parents[i]=db.bone_parents(i);
    update = [=]() mutable {
        simulation_velocity_halflife = options[0];
        simulation_rotation_halflife = options[1];
        simulation_run_fwrd_speed = options[2];
        simulation_walk_fwrd_speed = options[3];
        inertialize_blending_halflife = options[4];
        ik_enabled = options[5] != 0;
        adjustment_enabled = options[6] != 0;
        clamping_enabled = options[7] != 0;
        const vec3 last_root = simulation_position;
`+update+`
        const vec3 root = simulation_position;
        const vec3 forward = quat_mul_vec3(simulation_rotation, vec3(0,0,1));
        result[0]=root.x; result[1]=root.z; result[2]=atan2f(forward.x,forward.z);
        result[3]=(root.x-last_root.x)/dt; result[4]=(root.z-last_root.z)/dt;
        result[5]=frame_index; result[6]=lmm_enabled ? 1 : 0;
        for (int i=0;i<3;++i) {
            debug[2*i]=trajectory_positions(i+1).x-root.x;
            debug[2*i+1]=trajectory_positions(i+1).z-root.z;
        }
        for (int i=0;i<23;++i) {
            const vec3 p=global_bone_positions(i);
            result[7+i*3]=p.x; result[8+i*3]=p.y; result[9+i*3]=p.z;
            const quat q=global_bone_rotations(i);
            rotations[4*i]=q.x; rotations[4*i+1]=q.y; rotations[4*i+2]=q.z; rotations[4*i+3]=q.w;
        }
    };
}
}

extern "C" {
void reset(double) { update={}; make_stepper(); }
int initialize() { reset(0); return 1; }
float* state() { return result; }
int* skeleton() { return parents; }
float* orientations() { return rotations; }
float* debug_path() { return debug; }
void set_learned(int value) { input_learned = value; }
void set_option(int index, float value) {
    if (index >= 0 && index < 8) options[index] = value;
}
void step(float x,float z,float walk,int strafe,float cameraYaw) {
    input_x=x; input_z=z; input_walk=walk; input_strafe=strafe!=0;
    camera_azimuth=cameraYaw;
    update();
}
}

#ifndef __EMSCRIPTEN__
int main() {
    int learned, strafe; float x,z,walk,yaw;
    if (scanf("%d",&learned)!=1) return 1;
    set_learned(learned);
    if (!initialize()) return 1;
    while (scanf("%f %f %f %d %f",&x,&z,&walk,&strafe,&yaw)==5) {
        step(x,z,walk,strafe,yaw);
        for (float f : result) printf("%.9g ",f);
        puts("");
    }
}
#endif
`
await mkdir(out,{recursive:true})
await writeFile(resolve(out,'holden-port.cpp'), cpp)
