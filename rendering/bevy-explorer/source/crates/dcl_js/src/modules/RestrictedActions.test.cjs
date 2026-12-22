const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const protocolEnum = require('./protocolEnum.cjs');

function loadApi(ops = {}) {
  const context = { module: { exports: {} }, Deno: { core: { ops } } };
  vm.runInNewContext(fs.readFileSync(require.resolve('./RestrictedActions.js'), 'utf8'), context);
  return context.module.exports;
}

for (const [name, file] of [
  ['ExplorerUi', 'decentraland/sdk/components/common/explorer_ui.proto'],
  ['OpenExplorerUiResult', 'decentraland/kernel/apis/restricted_actions.proto'],
]) {
  test(`${name} exposes all protocol values and reverse names`, () => {
    const enumeration = loadApi()[name];
    assert.ok(enumeration, `${name} must be available at runtime`);
    const entries = protocolEnum(file, name);
    for (const [key, value] of entries) {
      assert.equal(enumeration[key], value, key);
      assert.equal(enumeration[value], key, String(value));
    }
    assert.equal(Object.keys(enumeration).length, entries.length * 2);
  });
}

test('a scene uses the exported names to request and interpret an explorer panel', async () => {
  const calls = [];
  const api = loadApi({ op_open_explorer_ui: async ui => { calls.push(ui); return 4; } });
  const result = await api.openExplorerUi({ ui: api.ExplorerUi.EU_MAP });
  assert.deepEqual(calls, [1]);
  assert.equal(result.openResult, api.OpenExplorerUiResult.REJECTED_FEATURE_DISABLED);
  assert.equal(api.OpenExplorerUiResult[result.openResult], 'REJECTED_FEATURE_DISABLED');
});
