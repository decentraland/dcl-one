import assert from 'node:assert/strict'
import {readFile, readdir, writeFile} from 'node:fs/promises'
import {join, resolve} from 'node:path'
import {pathToFileURL} from 'node:url'

function parseExport(text) {
  let offset = 0
  function value() {
    if (text[offset] === '"') return quoted()
    if (text[offset] === '(') return group()
    const start = offset
    while (offset < text.length && !'(),='.includes(text[offset])) offset++
    const token = text.slice(start, offset).trim()
    if (text[offset] === '(') return group()
    if (token === 'True' || token === 'False') return token === 'True'
    if (token && Number.isFinite(Number(token))) return Number(token)
    return token
  }
  function quoted() {
    let result = ''
    offset++
    while (offset < text.length) {
      const character = text[offset++]
      if (character === '"') return result
      result += character === '\\' ? text[offset++] : character
    }
    throw new Error('Unclosed UE text string')
  }
  function group() {
    offset++
    const list = [], fields = {}
    let named = false
    while (text[offset] !== ')') {
      const item = value()
      if (text[offset] === '=') {
        assert.equal(typeof item, 'string', 'Invalid UE text field')
        offset++
        fields[item] = value()
        named = true
      } else list.push(item)
      if (text[offset] === ',') offset++
      else assert.equal(text[offset], ')', 'UE text group at ' + text.slice(offset - 10, offset + 10))
    }
    offset++
    assert(!named || !list.length, 'Mixed named and numeric UE export members')
    return named ? fields : list
  }
  const parsed = value()
  assert.equal(offset, text.length, 'Unparsed UE text suffix')
  return parsed
}

function objectPath(asset) {
  return /'([^']+)'/.exec(asset)?.[1]
}

function compileRow(row) {
  if (!row?.type) return
  if (row.type === 'NestedChooser') return {nested: objectPath(parseExport(row.text).Chooser), disabled: row.disabled}
  assert.equal(row.type, 'AssetChooser', 'Unsupported GASP Mover Chooser result')
  return {path: row.asset, disabled: row.disabled}
}

function compileFilter(type, column) {
  const {PropertyBindingChain, DisplayName} = column.InputValue.Binding
  const key = PropertyBindingChain.join('.')
  const traceKey = DisplayName || key
  if (type === 'BoolColumn') return {key, traceKey, type: 'boolean', cells: column.RowValuesWithAny}
  if (type === 'FloatRangeColumn') return {key, traceKey, type: 'range',
    cells: column.RowValues.map(cell => ({min: cell.bNoMin ? null : cell.Min ?? 0, max: cell.bNoMax ? null : cell.Max ?? 0})),
    wrap: column.bWrapInput ? [column.MinValue ?? -180, column.MaxValue ?? 180] : undefined}
  const kinds = {EnumColumn: 'enum', MultiEnumColumn: 'bits', ChooserNameColumn: 'name'}
  assert(kinds[type], 'Unsupported GASP Mover Chooser filter ' + type)
  return {key, traceKey, type: kinds[type], cells: column.RowValues.map(cell => ({
    value: cell.Value ?? (type === 'ChooserNameColumn' ? 'None' : 0), comparison: cell.Comparison ?? 'MatchEqual'
  }))}
}

function compilePlayerSettings(fields) {
  const settings = {}
  for (const [name, value] of Object.entries(fields ?? {})) {
    const field = name.replace(/_\d+_[A-F0-9]+$/, '')
    if (field === 'StartTime') settings.startTime = value
    if (field === 'BlendTime') settings.blendTime = value
    if (field === 'BlendCurve') settings.blendOption = value
    if (field === 'BlendProfile' && value) settings.blendProfile = value
    if (field === 'Tags' && Array.isArray(value)) settings.tags = value
  }
  return settings
}

export async function readPoseBanks(directory) {
  const entries = (await readdir(directory)).filter(filename => /^PSD .*\.json$/.test(filename))
  const floatData = bytes => new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4)
  return Promise.all(entries.map(async file => {
    const prefix = join(directory, file.replace(/\.json$/, ''))
    const index = JSON.parse(await readFile(prefix + '.json', 'utf8'))
    restoreLegacyCurveDescriptions(index)
    const data = floatData(await readFile(prefix + '.f32'))
    const pca = index.pca ? floatData(await readFile(prefix + '.pca.f32')) : undefined
    return {index, data, pca}
  }))
}

function restoreLegacyCurveDescriptions(index) {
  const missing = index.channels.filter(channel => channel.type === 'PoseSearchFeatureChannel_Curve' && !channel.curve)
  if (!missing.length) return
  const schema = index.schema.split('.').at(-1)
  assert(missing.length === 2 && (schema === 'PSS_SM_Mover_Loops' || schema === 'PSS_SM_Mover_Spins'),
    'Re-export this unknown GASP schema with native Curve channel descriptions')
  const loops = schema === 'PSS_SM_Mover_Loops'
  for (const [component, channel] of missing.entries()) {
    Object.assign(channel, {curve: 'Phase', role: 'None', sampleTime: component ? Math.fround(loops ? -.03333 : -.01) : 0,
      blueprintOverride: false, pose: loops ? 'UseContinuingPose' : 'UseCharacterPose'})
  }
}

export async function compileGaspMoverChooser(directory, banks) {
  const exported = JSON.parse(await readFile(join(directory, 'mover-chooser.json'), 'utf8'))
  const tables = exported.tables.map(source => {
    const table = {path: source.path, rows: source.rows.map(row => compileRow(row) ?? {}), filters: [], fallback: compileRow(source.fallback)}
    for (const info of source.columns) {
      if (!info.type) continue
      const column = parseExport(info.text)
      if (info.type === 'PoseSearchColumn') {
        for (const database of info.databases ?? []) {
          const row = database.row === -2 ? table.fallback : table.rows[database.row]
          assert(row, 'Native Pose Match column references an unknown Chooser row')
          row.bank = database.path
        }
      } else if (info.type === 'OutputStructColumn') {
        for (const [index, settings] of (column.RowValues ?? []).entries())
          if (table.rows[index]) table.rows[index].settings = compilePlayerSettings(settings)
        if (table.fallback) table.fallback.settings = compilePlayerSettings(column.FallbackValue)
      } else if (info.type === 'RandomizeColumn') {
        table.weightedRandom = column.RowValues?.map(cell => typeof cell === 'number' ? cell : cell.Weight ?? 1)
      } else {
        table.filters.push(compileFilter(info.type, column))
      }
    }
    return table
  })

  const main = tables.find(table => table.path.endsWith('.CHT_MoverCharacterAnimations_PoseMatch'))
  assert(main, 'Native export is missing the GASP Mover Chooser root')
  const byPath = new Map(tables.map(table => [table.path, table]))
  const visited = new Set(), nextSource = new Map()
  const sources = new Map(banks.map(({index}) => [index.database,
    new Map(index.assets.map(asset => [asset.sourceIndex, asset.path]))]))
  function indexRows(table) {
    if (visited.has(table.path)) return
    visited.add(table.path)
    for (const row of table.fallback ? [...table.rows, table.fallback] : table.rows) {
      if (row.disabled) continue
      if (row.nested) {
        assert(byPath.has(row.nested), 'Missing authored nested Chooser ' + row.nested)
        indexRows(byPath.get(row.nested))
      } else if (row.bank) {
        const source = nextSource.get(row.bank) ?? 0
        row.sourceIndex = source
        nextSource.set(row.bank, source + 1)
        const expected = sources.get(row.bank)?.get(source)
        assert(!expected || row.path === expected, 'Native database source index differs for ' + expected + ' / ' + row.path)
      }
    }
  }
  indexRows(main)
  for (const [bank, known] of sources) {
    assert([...known.keys()].every(source => source < (nextSource.get(bank) ?? 0)),
      'Exported a PoseSearch database row absent from Chooser ' + bank)
  }
  return {root: main.path, tables}
}

export async function compileGaspTraversalChooser(directory, index) {
  const {tables:authored}=JSON.parse(await readFile(join(directory,'traversal-chooser.json'),'utf8'))
  const assets=new Set(index.assets.map(asset=>asset.path))
  const tables=authored.map(source=>{
    const table={path:source.path,rows:source.rows.map(row=>compileRow(row)??{}),filters:[]}
    for(const info of source.columns){
      const column=parseExport(info.text)
      if(info.type==='PoseSearchColumn'){
        for(const entry of info.databases??[]){
          if(entry.path!==index.database)continue
          const row=table.rows[entry.row]
          assert(row?.path&&assets.has(row.path),'Missing authored traversal montage in Pose Search')
          row.bank=entry.path
        }
      }else if(info.type==='OutputEnumColumn'){
        assert.equal(column.InputValue.Binding.DisplayName,'ActionType')
        table.actions=column.RowValues.map(value=>value.Value??0)
      }else{
        const filter=compileFilter(info.type,column)
        table.filters.push({...filter,key:filter.traceKey})
      }
    }
    return table
  })
  const root=tables.find(table=>table.path.endsWith('.CHT_TraversalMontages_Mover'))
  assert(root?.actions&&root.actions.length===root.rows.length,'Missing authored Mover traversal action rules')
  return {root:root.path,tables}
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [directory, output] = process.argv.slice(2)
  assert(directory && output, 'Pass a native probe index directory and output JSON')
  const banks = await readPoseBanks(directory)
  const compiled = await compileGaspMoverChooser(directory, banks)
  await writeFile(output, JSON.stringify(compiled))
  console.log({tables: compiled.tables.length, banks: banks.length})
}
