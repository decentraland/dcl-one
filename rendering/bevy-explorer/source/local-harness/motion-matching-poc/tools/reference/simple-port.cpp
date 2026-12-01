#include <cstring>
#include <memory>
#include "motion_matching.h"
#include "simple-spring.inc"

// These two fragments are extracted verbatim from the reference application.
#include "simple-controller.inc"

namespace {
mm::MotionDatabase db;
mm::CharacterPlayer player;
ControllerSim sim;
Trajectory traj_;
float walk_speed = 150.f, run_speed = 380.f;
float vel_halflife = .27f, rot_halflife = .27f;
float searched_goal_vx_, searched_goal_vz_, searched_goal_facing_;
int search_interval = 10, ignore_range = 20, ticks_since_search_;
bool force_search_on_input = true;
float query_[mm::kFeatureDim]{};
int idle_frame_ = 0;
float snapshot[7 + 38*3];
float orientations_[38*4];
float debug_[12];

template<typename T>
void disk(std::FILE* f, T* data, size_t count, bool write) {
    const size_t n = write ? std::fwrite(data, sizeof(T), count, f) : std::fread(data, sizeof(T), count, f);
    if (n != count) throw std::runtime_error("Invalid Simple database file");
}

template<typename T>
void array_file(std::FILE* f, std::vector<T>& v, size_t size, bool write) {
    if (!write) v.resize(size);
    disk(f,v.data(),size,write);
}

void database_file(bool write) {
    std::unique_ptr<std::FILE,decltype(&std::fclose)> file(std::fopen("simple.db", write ? "wb" : "rb"), std::fclose);
    if (!file) throw std::runtime_error("Could not open simple.db");
    auto* f = file.get();
    int header[] = {1, db.nframes, db.NumBones(), idle_frame_};
    disk(f,header,4,write);
    if (header[0] != 1 || header[1] < 2 || header[2] != 38) throw std::runtime_error("Unexpected Simple database dimensions");
    db.nframes = header[1]; idle_frame_ = header[3];
    disk(f,&walk_speed,1,write);
    disk(f,&run_speed,1,write);
    disk(f,&db.ground_height,1,write);
    for (auto* group : {&db.mean, &db.scale, &db.weight}) disk(f,group->data(),group->size(),write);
    db.bones.resize(header[2]);
    for (auto& b : db.bones) {
        disk(f,&b.ibone_parent,1,write);
        disk(f,b.transRelative,3,write);
    }
    const size_t n = db.nframes;
    array_file(f,db.clip_of_frame,n,write);
    array_file(f,db.valid,n,write);
    array_file(f,db.features,n*mm::kFeatureDim,write);
    array_file(f,db.root_dx,n,write);
    array_file(f,db.root_dz,n,write);
    array_file(f,db.root_dyaw,n,write);
    array_file(f,db.hips_pos,n,write);
    array_file(f,db.local_rot,n*db.bones.size(),write);
}

#include "simple-tick.inc"

void capture_output() {
    snapshot[0] = player.pos_x; snapshot[1] = player.pos_z; snapshot[2] = player.yaw;
    snapshot[3] = player.vel_x; snapshot[4] = player.vel_z;
    snapshot[5] = player.frame; snapshot[6] = player.transitions;
    for (size_t i=0;i<player.bones.size();++i) {
        const auto& bone = player.bones[i];
        auto p=bone.RootPosition();
        snapshot[7+3*i] = p[0]; snapshot[8+3*i] = p[1]; snapshot[9+3*i] = p[2];
        const auto* m = bone.affmat3Global;
        double rotation[9] = {m[0],m[1],m[2],m[4],m[5],m[6],m[8],m[9],m[10]};
        double q[4];
        delfem2::Quat_Mat3(q, rotation);
        for (int c=0;c<4;++c) orientations_[4*i+c] = q[c];
    }
    // The staged database stores weighted features. Invert normalization for the visible match.
    const float* match = db.Feature(player.frame);
    for (int i=0;i<3;++i) {
        debug_[2*i] = static_cast<float>(traj_.px[i] - player.pos_x);
        debug_[2*i+1] = static_cast<float>(traj_.pz[i] - player.pos_z);
        const int x=2*i,z=x+1;
        const auto denorm = [&](int j) { return match[j]*db.scale[j]/db.weight[j]+db.mean[j]; };
        double wx,wz;
        mm::LocalToWorld(player.yaw,denorm(x),denorm(z),wx,wz);
        debug_[6+x]=static_cast<float>(wx);
        debug_[6+z]=static_cast<float>(wz);
    }
}
}

extern "C" {
void reset(double yaw) {
    player.Init(db,idle_frame_,0,0,yaw);
    sim.Reset(0,0,static_cast<float>(yaw));
    ticks_since_search_ = 1000;
    searched_goal_vx_ = searched_goal_vz_ = searched_goal_facing_ = 0;
    player.transitions=0;
    sim.Predict(0,0,vel_halflife,rot_halflife,traj_);
    capture_output();
}

int initialize() {
    try {
        database_file(false);
        reset(0);
        return 1;
    } catch (const std::exception& e) {
        std::fprintf(stderr,"%s\n",e.what());
        return 0;
    }
}

float* state() { return snapshot; }
float* orientations() { return orientations_; }
float* debug_path() { return debug_; }
void set_option(int index, float value) {
    switch (index) {
        case 0: walk_speed = value; break;
        case 1: run_speed = value; break;
        case 2: vel_halflife = value; break;
        case 3: rot_halflife = value; break;
        case 4: search_interval = static_cast<int>(value); break;
        case 5: ignore_range = static_cast<int>(value); break;
        case 6: force_search_on_input = value != 0; break;
        case 7: player.inertialize = value != 0; break;
        case 8: player.blend_halflife = value; break;
    }
}

void step(float mx, float my, float run, int strafe, float cam_yaw) {
    const float fx = -std::sin(cam_yaw), fz = -std::cos(cam_yaw);
    const float rx = -fz, rz = fx;
    const float speed = walk_speed+(run_speed-walk_speed)*std::clamp(run,0.f,1.f);
    sim.goal_vx = (fx*my+rx*mx)*speed;
    sim.goal_vz = (fz*my+rz*mx)*speed;
    if (strafe) sim.goal_facing = std::atan2(fx,fz);
    else if (std::hypot(sim.goal_vx,sim.goal_vz)>1.f) sim.goal_facing = std::atan2(sim.goal_vx,sim.goal_vz);
    else sim.goal_facing = sim.facing;
    Tick();
    capture_output();
}
}

#ifndef __EMSCRIPTEN__
int main(int argc, char** argv) {
    if (argc > 1) {
        std::vector<mm::ClipSource> clips;
        for (int i=1;i<argc;++i) clips.push_back({argv[i],argv[i]});
        std::string log;
        const bool loaded=db.Load(clips,5.644,{14,9,23,18,25,20},log);
        std::fputs(log.c_str(),stdout);
        if (!loaded) return 1;
        db.Normalize(mm::FeatureWeights{});
        #include "simple-defaults.inc"
        database_file(true);
        return 0;
    }
    if (!initialize()) return 1;
    float x,z,run,cam;
    int strafe;
    while (std::scanf("%f %f %f %d %f",&x,&z,&run,&strafe,&cam)==5) {
        step(x,z,run,strafe,cam);
        for (const float value : snapshot) std::printf("%.9g ",value);
        std::puts("");
    }
}
#endif
