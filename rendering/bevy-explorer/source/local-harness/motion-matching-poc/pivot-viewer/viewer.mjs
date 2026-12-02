import * as THREE from 'three'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import { clone } from 'three/addons/utils/SkeletonUtils.js'
import { makeCycle } from './playback.mjs'

const byId = id => document.getElementById(id)
const status = byId('status')
const grid = byId('grid')
const canvas = byId('renderer')
const gltf = new GLTFLoader()
const models = new Map()
const nativePoses = new Map()
const panels = []
const gaits = [['walk', 'Walk'], ['jog', 'Jog'], ['run', 'Run / Sprint'], ['mixed', 'Смешанный темп'], ['idle', 'На месте']]
const sourceGait = source => source.gait ?? (source.rig === 'dcl' ? 'jog' : 'mixed')
const rootLabels = {
  mocap: 'Траектория исходного клипа',
  recorded: 'Траектория из оригинальной игры',
  synthetic: 'Синтетическая траектория DCL',
  stationary: 'Поворот на месте',
}
const meters = new Intl.NumberFormat('ru', { maximumFractionDigits: 2 })
let playing = true
let direction = 'both'
let rootMotion = true
let dirty = true

function cached(cache, key, read) {
  if (!cache.has(key)) {
    cache.set(key, read(key).catch(error => {
      cache.delete(key)
      throw error
    }))
  }
  return cache.get(key)
}

function loadGltf(url) {
  return cached(models, url, key => gltf.loadAsync(key))
}

async function fetchResource(url) {
  const response = await fetch(url)
  if (!response.ok) throw Error(url + ': HTTP ' + response.status)
  return response
}

function bindDcl(model, clips) {
  const channels = new Map()
  const rest = new Map()
  let previous
  for (const [url, clip] of clips) {
    const tracks = []
    for (const track of clip.tracks) {
      const name = THREE.PropertyBinding.parseTrackName(track.name)
      const object = model.getObjectByName(name.nodeName)
      const property = object?.[name.propertyName]
      if (!property?.fromArray) continue
      if (!rest.has(property)) rest.set(property, property.toArray())
      const interpolant = track.createInterpolant()
      tracks.push({ property, interpolant })
    }
    if (!tracks.length) throw Error('Клип не совпадает с ригом DCL: ' + clip.name)
    channels.set(url, tracks)
  }
  return (key, time) => {
    if (key !== previous) {
      for (const [property, value] of rest) property.fromArray(value)
      previous = key
    }
    for (const { property, interpolant } of channels.get(key)) property.fromArray(interpolant.evaluate(time))
  }
}

function bindNative(model, source, poseData) {
  const unreal = source.rig === 'gasp'
  const bones = source.bones.map((name, i) => i === 0 && unreal ? undefined : model.getObjectByName(name))
  const matched = bones.filter(Boolean).length
  if (matched < (unreal ? 70 : bones.length)) throw Error('Клип не совпадает с исходным ригом: ' + source.label)
  const stride = source.bones.length * 7
  const q = new THREE.Quaternion()
  return (key, time) => {
    const data = poseData.get(key)
    const frame = Math.min(data.length / stride - 1, time * source.rate)
    const start = Math.floor(frame) * stride, end = Math.ceil(frame) * stride
    const alpha = frame - Math.floor(frame)
    for (let i = 0; i < bones.length; i++) {
      const bone = bones[i]
      if (!bone) continue
      const a = start + i * 7, b = end + i * 7
      const at = j => data[a + j] + (data[b + j] - data[a + j]) * alpha
      // Unreal centimeters, Z-up left handed → glTF meters, Y-up right handed.
      if (unreal) {
        bone.position.set(at(0) * .01, at(2) * .01, at(1) * .01)
        bone.quaternion.set(-data[a + 3], -data[a + 5], -data[a + 4], data[a + 6])
          .slerp(q.set(-data[b + 3], -data[b + 5], -data[b + 4], data[b + 6]), alpha).normalize()
      } else {
        bone.position.set(at(0), at(1), at(2))
        bone.quaternion.fromArray(data, a + 3).slerp(q.fromArray(data, b + 3), alpha)
      }
    }
    for (const [bar, end] of source.segments ?? []) {
      bones[bar].scale.y = 2 * bones[bar].position.distanceTo(bones[end].position)
    }
  }
}

function makeScene() {
  const scene = new THREE.Scene()
  scene.background = new THREE.Color(0x293d42)
  scene.add(new THREE.HemisphereLight(0xfffaf0, 0xafcbd3, 2.45))
  const light = new THREE.DirectionalLight(0xfff0d7, 2.5)
  light.position.set(-4, 9, 6)
  scene.add(light)
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(52, 52), new THREE.MeshLambertMaterial({ color: 0x254244 }))
  ground.rotation.x = -Math.PI / 2
  ground.position.y = -.014
  scene.add(ground)
  const gridLines = new THREE.GridHelper(40, 80, 0x7d9696, 0x375355)
  gridLines.position.y = -.009
  scene.add(gridLines)
  const line = new THREE.Line(new THREE.BufferGeometry().setFromPoints([
    new THREE.Vector3(-20, -.005, 0), new THREE.Vector3(20, -.005, 0),
  ]), new THREE.LineBasicMaterial({ color: 0xf3b786 }))
  scene.add(line)
  const root = new THREE.Group()
  scene.add(root)
  const footprint = new THREE.Mesh(new THREE.CircleGeometry(.21, 28), new THREE.MeshBasicMaterial({ color: 0x142628, transparent: true, opacity: .66 }))
  footprint.rotation.x = -Math.PI / 2
  footprint.position.y = -.004
  scene.add(footprint)
  const path = new THREE.Line(new THREE.BufferGeometry(), new THREE.LineBasicMaterial({ color: 0x90f4df }))
  path.visible = false
  scene.add(path)
  return { scene, root, footprint, path, camera: new THREE.OrthographicCamera(-1, 1, 1, -1, .1, 45) }
}

function setupCycle(panel) {
  panel.cycle = makeCycle(panel.source, direction, panel.jogDuration, byId('runway').checked)
  panel.time = direction === 'both' ? Math.max(0, panel.cycle.passes[0].cue - .25) : 0
  panel.scrub.max = panel.cycle.duration
  dirty = true
}

async function selectSource(panel, source) {
  const selection = ++panel.selection
  panel.loading.textContent = 'Загружаю клип…'
  panel.scrub.disabled = true
  try {
    const model = clone((await loadGltf(source.model)).scene)
    model.traverse(object => {
      if (object.isSkinnedMesh) object.frustumCulled = false
    })
    let pose
    let jogDuration
    if (source.rig === 'dcl') {
      const keys = [source.jog, ...source.clips.map(clip => clip.pose)]
      const clips = new Map(await Promise.all(keys.map(async key => [key, (await loadGltf(key)).animations[0]])))
      jogDuration = clips.get(source.jog).duration
      pose = bindDcl(model, clips)
    } else {
      const data = new Map(await Promise.all(source.clips.map(async clip => [clip.pose,
        await cached(nativePoses, clip.pose, async key => new Float32Array(await (await fetchResource(key)).arrayBuffer())),
      ])))
      pose = bindNative(model, source, data)
    }
    if (selection !== panel.selection) return
    const old = panel.cycle?.sample(panel.time)
    const oldPass = panel.cycle?.passes.find(pass => pass.side === old?.side)
    const previousModel = panel.model
    panel.root.clear()
    panel.root.add(model)
    previousModel?.traverse(object => { if (object.isSkinnedMesh) object.skeleton.dispose() })
    Object.assign(panel, { model, pose, source, jogDuration })
    setupCycle(panel)
    const nextPass = panel.cycle.passes.find(pass => pass.side === old?.side)
    if (oldPass && nextPass) {
      const aligned = nextPass.cue + old.t - oldPass.cue
      panel.time = Math.max(nextPass.start, Math.min(aligned, nextPass.start + nextPass.duration - 1e-6))
    }
    panel.element.dataset.source = source.id
    panel.loading.textContent = ''
    panel.scrub.disabled = false
    panel.select.title = source.credit ?? source.label
  } catch (error) {
    if (selection !== panel.selection) return
    panel.loading.textContent = 'Ошибка загрузки. Выбери другой клип.'
    const previous = panel.source?.id
    if ([...panel.select.options].some(option => option.value === previous)) panel.select.value = previous
    panel.scrub.disabled = !panel.cycle
    console.error(error)
  }
}

function setPlaying(value) {
  playing = value
  byId('play').textContent = playing ? 'Пауза' : 'Играть'
  byId('play').setAttribute('aria-pressed', String(playing))
  dirty = true
}

function step(seconds) {
  setPlaying(false)
  for (const panel of panels) panel.time += seconds
}

function fillSources(select, sources) {
  select.replaceChildren()
  for (const [gait, label] of gaits) {
    const group = document.createElement('optgroup')
    group.label = label
    for (const source of sources) {
      if (sourceGait(source) === gait) {
        group.append(new Option(source.label, source.id))
      }
    }
    if (group.children.length) select.append(group)
  }
}

function filterGait(sources, gait) {
  const visible = gait === 'all' ? sources : sources.filter(source => sourceGait(source) === gait)
  const current = panels.map(panel => visible.find(source => source.id === panel.select.value))
  const usedRigs = new Set(current.filter(Boolean).map(source => source.rig))
  const usedSources = new Set(current.filter(Boolean))
  panels.forEach((panel, index) => {
    const source = current[index] ?? visible.find(source => !usedRigs.has(source.rig)) ??
      visible.find(source => !usedSources.has(source)) ?? visible[0]
    usedRigs.add(source.rig)
    usedSources.add(source)
    fillSources(panel.select, visible)
    panel.select.value = source.id
    if (!current[index]) void selectSource(panel, source)
  })
}

function makePanel(sources, index) {
  const element = byId('panel').content.firstElementChild.cloneNode(true)
  element.setAttribute('aria-label', 'Окно '+(index + 1))
  const select = element.querySelector('.source')
  fillSources(select, sources)
  const scrub = element.querySelector('.scrub')
  const rate = element.querySelector('.playback-rate input')
  const rateOutput = element.querySelector('.playback-rate output')
  const panel = {
    ...makeScene(), selection: 0, time: 0, rate: rate.valueAsNumber, element, select, scrub,
    viewport: element.querySelector('.viewport'), loading: element.querySelector('.panel-status'),
    output: element.querySelector('.timeline output'), directionLabel: element.querySelector('.direction'),
    segmentLabel: element.querySelector('.segment'),
    trajectory: element.querySelector('.trajectory'),
  }
  select.addEventListener('change', () => selectSource(panel, sources.find(source => source.id === select.value)))
  scrub.addEventListener('input', () => {
    setPlaying(false)
    panel.time = Math.min(Number(scrub.value), panel.cycle.duration - 1e-6)
    dirty = true
  })
  const updateRate = () => {
    panel.rate = rate.valueAsNumber
    rateOutput.value = panel.rate.toFixed(2).replace('.', ',') + '×'
    rate.setAttribute('aria-valuetext', rateOutput.value)
  }
  rate.addEventListener('input', updateRate)
  updateRate()
  grid.append(element)
  panels.push(panel)
  return panel
}

function renderPanel(renderer, panel, bounds, overviewSize) {
  if (!panel.cycle) return
  const box = panel.viewport.getBoundingClientRect()
  if (box.bottom < 0 || box.top > innerHeight) return
  const left = Math.round(box.left - bounds.left), bottom = Math.round(bounds.bottom - box.bottom)
  const w = Math.round(box.width), h = Math.round(box.height)
  if (w < 1 || h < 1) return
  const result = panel.cycle.sample(panel.time)
  const cycleFrame = panel.cycle.frame
  const [x, y, z, yaw] = result.root
  panel.root.position.set(rootMotion ? x : 0, rootMotion ? y : 0, rootMotion ? z : 0)
  panel.root.rotation.y = yaw
  panel.footprint.position.x = panel.root.position.x
  panel.footprint.position.z = panel.root.position.z
  panel.pose(result.clip, result.time)
  panel.path.visible = rootMotion && byId('path').checked
  if (panel.path.visible && panel.displayedPath !== result.pass) {
    panel.displayedPath = result.pass
    panel.path.geometry.dispose()
    panel.path.geometry = new THREE.BufferGeometry().setAttribute('position', new THREE.BufferAttribute(result.pass.path, 3))
  }

  const centerX = rootMotion ? cycleFrame.x : 0, centerZ = rootMotion ? cycleFrame.z : 0
  const view = byId('projection').value
  const review = view !== 'overview'
  const halfWidth = review ? 1.32 * w / h : Math.max(overviewSize / 2, 1.5 * w / h)
  const halfHeight = halfWidth * h / w
  const camera = panel.camera
  camera.left = -halfWidth
  camera.right = halfWidth
  camera.top = halfHeight
  camera.bottom = -halfHeight
  const cx = review ? panel.root.position.x : centerX
  const cz = review ? panel.root.position.z : centerZ
  camera.up.set(0, view === 'top' ? 0 : 1, view === 'top' ? -1 : 0)
  if (view === 'top') camera.position.set(cx, 12, cz)
  else if (view === 'front') camera.position.set(cx + 10, .82, cz)
  else if (view === 'side') camera.position.set(cx, .82, cz + 10)
  else camera.position.set(cx + .16, 3.2, cz + 10)
  camera.lookAt(cx, .82, cz)
  camera.updateProjectionMatrix()
  renderer.setViewport(left, bottom, w, h)
  renderer.setScissor(left, bottom, w, h)
  renderer.render(panel.scene, camera)

  panel.directionLabel.textContent = result.side > 0 ? 'Слева → вправо' : 'Справа → влево'
  panel.segmentLabel.textContent = result.label
  panel.scrub.value = result.t
  panel.output.value = result.t.toFixed(2) + ' / ' + panel.cycle.duration.toFixed(2) + ' с'
  if (panel.measuredPass !== result.pass) {
    panel.measuredPass = result.pass
    const { clipName, length, yaw } = result.pass
    const kind = panel.source.rootKind ?? (panel.source.rig === 'dcl' ? 'synthetic' : 'mocap')
    const sides = panel.source.clips.length === 1 ? ' · один дубль' : ''
    panel.trajectory.textContent = `${rootLabels[kind] ?? kind} · ${meters.format(length)} м · ${Math.round(Math.abs(yaw))}°${sides}`
    panel.trajectory.title = clipName
  }
}

async function start() {
  const sources = await (await fetchResource('/library.json')).json()
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true })
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5))
  renderer.toneMapping = THREE.ACESFilmicToneMapping
  renderer.toneMappingExposure = 1.05
  renderer.setClearColor(0, 0)
  renderer.autoClear = false
  canvas.addEventListener('webglcontextlost', () => {
    status.textContent = 'Потерян WebGL. Обнови вкладку.'
    setPlaying(false)
  })
  const defaults = ['authored', 'generated', 'dcl-gasp-turn', 'gasp-turn']
  await Promise.all(defaults.map((key, index) => {
    const panel = makePanel(sources, index)
    panel.select.value = key
    return selectSource(panel, sources.find(source => source.id === key))
  }))
  status.textContent = ''
  byId('play').onclick = () => setPlaying(!playing)
  byId('back').onclick = () => step(-1 / 60)
  byId('next').onclick = () => step(1 / 60)
  byId('root').onchange = event => { rootMotion = event.target.checked; dirty = true }
  byId('path').onchange = () => { dirty = true }
  byId('projection').onchange = () => { dirty = true }
  byId('runway').onchange = () => {
    for (const panel of panels) if (panel.source?.rig === 'dcl') setupCycle(panel)
  }
  for (const radio of byId('gait-filter').querySelectorAll('input')) {
    radio.disabled = radio.value !== 'all' && !sources.some(source => sourceGait(source) === radio.value)
  }
  byId('gait-filter').onchange = event => filterGait(sources, event.target.value)
  byId('directions').onchange = event => {
    direction = event.target.value
    for (const panel of panels) if (panel.source) setupCycle(panel)
  }
  byId('cue').onclick = () => {
    const lead = panels.find(panel => panel.cycle)
    if (!lead) return
    const side = lead.cycle.sample(lead.time).side
    for (const panel of panels) {
      const pass = panel.cycle?.passes.find(pass => pass.side === side) ?? panel.cycle?.passes[0]
      if (pass) panel.time = pass.cue + 1e-7
    }
    setPlaying(false)
  }
  document.addEventListener('keydown', event => {
    if (event.target.closest('button, input, select') || event.altKey || event.ctrlKey || event.metaKey) return
    if (event.code === 'Space') setPlaying(!playing)
    else if (event.code === 'ArrowLeft') step(-1 / 60)
    else if (event.code === 'ArrowRight') step(1 / 60)
    else return
    event.preventDefault()
  })
  new ResizeObserver(() => { dirty = true }).observe(grid)
  addEventListener('scroll', () => { dirty = true }, { passive: true })
  let lastTime = performance.now()
  let lastWidth = 0, lastHeight = 0
  function redraw(now) {
    const dt = Math.min(.1, (now - lastTime) * .001)
    lastTime = now
    if (playing || dirty) {
      const bounds = canvas.getBoundingClientRect()
      const width = Math.round(bounds.width), height = Math.round(bounds.height)
      if (width !== lastWidth || height !== lastHeight) {
        renderer.setSize(width, height, false)
        lastWidth = width
        lastHeight = height
      }
      renderer.setScissorTest(false)
      renderer.clear()
      renderer.setScissorTest(true)
      const overviewSize = rootMotion ? Math.max(...panels.map(panel => panel.cycle?.frame.width ?? 0)) + 2.15 : 0
      for (const panel of panels) {
        if (playing && panel.cycle) panel.time += dt * panel.rate
        renderPanel(renderer, panel, bounds, overviewSize)
      }
      dirty = false
    }
    requestAnimationFrame(redraw)
  }
  requestAnimationFrame(redraw)
}

start().catch(error => {
  status.textContent = 'Не удалось запустить стенд. Проверь WebGL и локальные ассеты.'
  console.error(error)
})
