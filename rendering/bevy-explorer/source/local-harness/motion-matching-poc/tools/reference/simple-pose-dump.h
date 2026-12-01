// Include above App and call DumpSimplePose after each controller self-test Tick.
// affmat3Global contains the actual rendered pose, including inertialization.
#pragma once
#include <fstream>
#include <iomanip>

inline void DumpSimplePose(const std::string& dir, int phase, int tick, const mm::CharacterPlayer& player) {
  static std::ofstream out(dir + "/rendered-poses.txt");
  if (!out) throw std::runtime_error("Could not open Simple pose capture");
  if (phase == 0 && tick == 1) {
    for (const auto& bone : player.bones) out << bone.name << ' ';
    out << '\n' << std::setprecision(10);
  }
  out << phase << ' ' << tick << ' ' << player.frame << ' ' << player.pos_x << ' '
      << player.pos_z << ' ' << player.yaw;
  for (const auto& bone : player.bones) {
    for (int i = 0; i < 12; ++i) out << ' ' << bone.affmat3Global[i];
  }
  out << '\n';
}
