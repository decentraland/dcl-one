import { mkdir, readFile, writeFile, copyFile } from 'node:fs/promises'
import { resolve } from 'node:path'

const [upstream, build] = process.argv.slice(2).map(path => resolve(path))
if (!build) throw Error('Pass the Simple checkout and a scratch build directory')
await mkdir(build, { recursive: true })
const app = (await readFile(resolve(upstream, 'Source/main.cpp'), 'utf8')).replaceAll('\r\n', '\n')
function section(start, end) {
  const a = app.indexOf(start)
  const b = app.indexOf(end, a)
  if (a < 0 || b < a) throw Error('Unexpected upstream layout at ' + start)
  return app.slice(a, b)
}
const simulation = section('struct Trajectory {', '// ============================================================================ app')
const tick = section('  void Tick() {\n', '  void TickPath(')
  .replace(/    bool input_changed = false;[\s\S]*?    \/\/ query =/, section('      sim.Tick(', '    } else {\n      TickPath')
    .replace('      input_changed =', '      const bool input_changed =') + '\n    // query =')
  .replace(/      const auto t0 =[^\n]+\n/, '')
  .replace(/      search_ms_ =[^\n]+\n      \+\+searches_;\n/, '')
  .replace(/      current_cost_ =/, '      const float current_cost_ =')
  .replace(/      best_cost_ = best_cost;\n/, '')
  .replace(/    history_.*\n    while \(history_.*\n/, '')
const defaults = section('    // walk / run speeds that exist', '  void SetupDefaultPath()').trimEnd()
  .replace(/\n  }$/, '').replace('        db_log_ += buf;\n', '')
const trajectory = (await readFile(resolve(upstream, 'traj.h'), 'utf8')).replaceAll('\r\n', '\n')
const spring = trajectory.slice(trajectory.indexOf('float halflife_to_damping('), trajectory.indexOf('void spring_character_predict('))
const compat = resolve(build, 'compat/delfem2')
await mkdir(compat, { recursive: true })
const mat3 = await readFile(resolve(upstream, '3rd_party/delfem2/include/delfem2/mat3.cpp'), 'utf8')
await Promise.all([
  writeFile(resolve(compat, 'mat3.cpp'), mat3.replace('m.mat[i * 3 + j]', 'm.p_[i * 3 + j]')),
  writeFile(resolve(build,'simple-spring.inc'), spring),
  writeFile(resolve(build,'simple-controller.inc'), simulation),
  writeFile(resolve(build,'simple-tick.inc'), tick),
  writeFile(resolve(build,'simple-defaults.inc'), defaults),
  copyFile(new URL('./simple-port.cpp', import.meta.url), resolve(build,'simple-port.cpp')),
])
