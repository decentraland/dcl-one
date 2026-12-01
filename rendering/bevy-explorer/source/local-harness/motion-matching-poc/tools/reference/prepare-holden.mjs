import { readFile, writeFile } from 'node:fs/promises'

const [sourcePath, scenarioPath, output] = process.argv.slice(2)
let source = await readFile(sourcePath, 'utf8')

function insert(anchor, replacement) {
  if (source.split(anchor).length !== 2) throw Error(`Expected one upstream anchor: ${anchor}`)
  source = source.replace(anchor, replacement)
}

if (scenarioPath === '--keyboard') {
  insert('IsGamepadButtonDown(GAMEPAD_PLAYER, GAMEPAD_BUTTON_RIGHT_FACE_DOWN) ? 1.0f : 0.0f,',
    '(IsGamepadButtonDown(GAMEPAD_PLAYER, GAMEPAD_BUTTON_RIGHT_FACE_DOWN) || IsKeyDown(KEY_LEFT_CONTROL)) ? 1.0f : 0.0f,')
  insert('        vec3 gamepadstick_right = gamepad_get_stick(GAMEPAD_STICK_RIGHT);',
    `        vec3 gamepadstick_right = gamepad_get_stick(GAMEPAD_STICK_RIGHT);
        const vec3 keyboard(
            float(IsKeyDown(KEY_D)) - float(IsKeyDown(KEY_A)), 0.0f,
            float(IsKeyDown(KEY_S)) - float(IsKeyDown(KEY_W)));
        if (length(keyboard) > 0.0f) gamepadstick_left = normalize(keyboard);
        gamepadstick_right.x += float(IsKeyDown(KEY_RIGHT)) - float(IsKeyDown(KEY_LEFT));`)
  await writeFile(output, source)
  process.exit(0)
}

const scenario = JSON.parse(await readFile(scenarioPath, 'utf8'))
if (scenario.id !== 'turn180-full-run-W' || scenario.fps !== 60) throw Error('Expected the LOCOMOTION 60 Hz reversal scenario')
const events = scenario.events.map(({ t, fwd, right }) => `{${Math.round(t * scenario.fps)}, ${fwd}, ${right}}`).join(', ')
const settle = Math.round(scenario.settle * scenario.fps)
const duration = Math.round(scenario.duration * scenario.fps)
insert('#include <functional>', '#include <functional>\n#include <filesystem>\n#include <fstream>\n#include <string>')
insert('int main(void)', 'int main(int argc, char** argv)')
insert('    bool lmm_enabled = false;', '    bool lmm_enabled = argc > 2 && std::string(argv[2]) == "learned";')
insert('    auto update_func = [&]()', `    if (argc < 2) return 2;
    const std::filesystem::path output(argv[1]);
    std::filesystem::create_directories(output);
    std::ofstream trace(output / "trace.json");
    trace << R"({"client":"Holden C++","scenario":"${scenario.id}","dataset":"LAFAN1","footLock":true,"learned":)"
          << std::boolalpha << lmm_enabled << R"(,"frames":[)";
    struct ReplayInput { int frame; float fwd; float right; };
    const ReplayInput inputs[] = {${events}};
    int tick = -${settle};
    ReplayInput input{};
    const int pictures[] = {0, 48, 89, 95, 101, 108, 120, 144, 180, 192, 207, 252};
    int picture = 0;
    const auto write_point = [&trace](const vec3& p) {
        trace << R"({"x":)" << -p.x << R"(,"y":)" << p.y << R"(,"z":)" << -p.z << '}';
    };
    auto update_func = [&]()`)
insert('        vec3 gamepadstick_left = gamepad_get_stick(GAMEPAD_STICK_LEFT);',
  `        for (auto next : inputs) if (tick >= next.frame) input = next;
        vec3 gamepadstick_left(input.right, 0.0f, -input.fwd);`)
insert('        EndDrawing();', `        EndDrawing();
        if (tick >= 0) {
            if (tick > 0) trace << ',';
            const vec3 forward = quat_mul_vec3(global_bone_rotations(0), vec3(0, 0, 1));
            trace << R"({"t":)" << tick / 60.0 << R"(,"fwd":)" << input.fwd
                  << R"(,"avatarYaw":)" << std::atan2(-forward.x, -forward.z) * 180.0 / PIf
                  << R"(,"pose":)" << frame_index << R"(,"simulation":)";
            write_point(simulation_position);
            trace << R"(,"avatar":)"; write_point(global_bone_positions(0));
            trace << R"(,"leftToe":)"; write_point(global_bone_positions(Bone_LeftToe));
            trace << R"(,"rightToe":)"; write_point(global_bone_positions(Bone_RightToe));
            trace << R"(,"leftContact":)" << curr_bone_contacts(0)
                  << R"(,"rightContact":)" << curr_bone_contacts(1) << '}';
            if (picture < 12 && tick == pictures[picture]) {
                const auto name = (output / (std::to_string(picture++) + ".png")).string();
                Image frame = LoadImageFromScreen();
                ExportImage(frame, name.c_str());
                UnloadImage(frame);
            }
        }
        ++tick;`)
insert('    while (!WindowShouldClose())', `    while (!WindowShouldClose() && tick < ${duration})`)
insert('    // Unload stuff and finish', '    trace << "]}";\n    // Unload stuff and finish')
await writeFile(output, source)
