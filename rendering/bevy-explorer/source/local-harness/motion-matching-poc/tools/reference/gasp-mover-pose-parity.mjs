import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {join} from 'node:path'
import {createGaspMoverChooser, eligibleChooserRows} from '../../references/gasp-mover/pose-chooser.ts'
import {createPoseQuery, createRecordedCurveSampler, createRecordedWorldBones} from '../../references/gasp-mover/pose-query.ts'
import {compileGaspMoverChooser, readPoseBanks} from './gasp-mover-pose-chooser.mjs'

const prefixes = process.argv.slice(2)
assert(prefixes.length, 'Pass one or more fresh GASP Mover native trace prefixes')
let total = 0

function decodeValue(type, bytes) {
  const buffer = Buffer.from(bytes)
  if (type === 'boolean' && buffer.length === 4) return buffer.readUInt32LE() !== 0
  if (type === 'range' && buffer.length === 8) return buffer.readDoubleLE()
  if ((type === 'bits' || type === 'enum') && buffer.length === 1) return buffer[0]
  if (type === 'name' && buffer.length >= 5) {
    const length = buffer.readInt32LE()
    return length < 0 ? buffer.subarray(4, 4 - length * 2 - 2).toString('utf16le')
      : buffer.subarray(4, 4 + length - 1).toString()
  }
}

for (const prefix of prefixes) {
  const directory = prefix + '.index'
  const nativeChooser = JSON.parse(await readFile(join(directory, 'mover-chooser.json'), 'utf8'))
  const banks = await readPoseBanks(directory)
  const data = await compileGaspMoverChooser(directory, banks)
  const solver = createGaspMoverChooser(data, banks)
  const rows = (await readFile(prefix + '.queries.ndjson', 'utf8')).trim().split(/\r?\n/).map(line => JSON.parse(line))
  const groups = new Map()
  for (const row of rows) {
    const key = row.animInstance + '|' + Math.round(row.time * 60)
    let group = groups.get(key)
    if (!group) groups.set(key, group = {choices: new Map(), values: new Map()})
    if (row.type === 'chooser') group.choices.set(row.chooserId, row.rows)
    if (row.type === 'chooserValue') {
      let values = group.values.get(row.chooserId)
      if (!values) group.values.set(row.chooserId, values = new Map())
      values.set(row.key, row.bytes)
    }
    if (row.query) row.events = group
  }

  const tableId = new Map(nativeChooser.tables.map(table => [table.path, table.objectId]))
  const bankById = new Map(banks.map(bank => [bank.index.objectId, bank]))
  const queries = new Map(banks.map(({index}) => [index.database, createPoseQuery(index.cardinality, index.channels)]))
  const fieldError = new Map()
  const misses = []
  let observed = 0, chose = 0, poseMatches = 0, buildError = 0, maxCostError = 0
  for (const row of rows) {
    if (!row.query) continue
    const bank = bankById.get(row.objectId)
    assert(bank, 'Native PoseSearch dispatch refers to an unexported database')
    const expected = row.candidates.filter(([, flags]) => flags & 4)
      .sort((a, b) => Math.abs(a[2] - row.selectedCost) - Math.abs(b[2] - row.selectedCost))[0]
    if (!expected) continue
    const {index} = bank
    const asset = index.assets.find(asset => expected[0] >= asset.first && expected[0] < asset.first + asset.count)
    assert(asset)
    const histories = Object.fromEntries(row.histories.map(history => [history.role, history]))
    const boneIndices = {}
    for (const channel of index.channels) {
      if (channel.boneIndex >= 0) (boneIndices[channel.role] ??= {})[channel.bone] = channel.boneIndex
      if (channel.originBoneIndex >= 0) (boneIndices[channel.originRole] ??= {})[channel.originBone] = channel.originBoneIndex
    }
    const worldBone = createRecordedWorldBones(histories, boneIndices)
    const curveAt = createRecordedCurveSampler(histories)
    const continuing = row.candidates.find(([, flags]) => flags & 2)
    assert(!continuing, 'This check requires the Blueprint dispatch path with no supplied continuing pose')
    const reconstruct = queries.get(index.database)({worldBone, curveAt})
    for (let i = 0; i < row.query.length; i++) {
      const error = Math.abs(row.query[i] - reconstruct[i])
      buildError = Math.max(buildError, error)
      const label = index.database.split(':').at(-1) + ' ' + i
      fieldError.set(label, Math.max(fieldError.get(label) ?? 0, error))
    }
    // One dispatch may search multiple databases. Only its global winning row is a Chooser output.
    if (Math.abs(expected[2] - row.selectedCost) > 1e-5) continue
    const matches = data.tables.filter(table => {
      const selected = row.events.choices.get(tableId.get(table.path))?.[0]
      const cell = selected === -2 ? table.fallback : table.rows[selected]
      return cell?.bank === index.database && cell.sourceIndex === asset.sourceIndex
    })
    assert.equal(matches.length, 1, 'Expected one native Pose Match leaf table at ' + row.time + ' for ' + asset.path)
    const [table] = matches
    const context = {}, values = row.events.values.get(tableId.get(table.path))
    for (const filter of table.filters) {
      const captured = values?.get(filter.traceKey)
      if (!captured) continue
      const value = decodeValue(filter.type, captured)
      assert.notEqual(value, undefined, 'Unsupported native Chooser value encoding for ' + filter.key)
      context[filter.key] = value
    }
    const search = solver.choose({context, worldBone, curveAt}, table.path)
    observed++
    if (search?.row === row.events.choices.get(tableId.get(table.path))?.[0]) chose++
    if (search?.pose === expected[0]) poseMatches++
    else misses.push({time: row.time, table: table.path.split(':').at(-1), expected: expected[0],
      got: search?.pose, cost: expected[2], ours: search?.cost, eligible: eligibleChooserRows(table, context)})
    if (search) maxCostError = Math.max(maxCostError, Math.abs(search.cost - expected[2]))
  }
  const worst = [...fieldError.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4)
  console.log(JSON.stringify({prefix, tables: data.tables.length, banks: banks.length, observed, chose, poseMatches, buildError, maxCostError, worst, misses}))
  assert(observed > 0, 'No native pose searches in this case')
  total += observed
  assert(buildError < .005, 'Reconstructed features diverge from native trajectory and pose history')
  assert.equal(chose, observed, 'Reconstructed Chooser rows diverge')
  assert.equal(poseMatches, observed, 'Live search selected different source poses')
  assert(maxCostError < .001, 'Reconstructed best pose cost differs from Unreal')
}
assert(total >= 8, 'Too few native pose searches to validate')
