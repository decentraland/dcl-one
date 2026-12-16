const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// An enum of library/protocol/proto, as [name, number] pairs, for the tests of the modules that repeat it.
module.exports = function protocolEnum(file, name) {
  let root = __dirname;
  while (!fs.existsSync(path.join(root, 'library/protocol/proto'))) {
    const parent = path.dirname(root);
    assert.notEqual(parent, root, 'repository protocol directory must be available');
    root = parent;
  }
  const source = fs.readFileSync(path.join(root, 'library/protocol/proto', file), 'utf8');
  const body = source.match(new RegExp(`enum ${name}\\s*\\{([^}]+)\\}`));
  assert.ok(body, `protocol enum ${name} must exist`);
  const entries = [...body[1].matchAll(/\b(\w+)\s*=\s*(-?\d+)\s*;/g)]
    .map(([, key, value]) => [key, Number(value)]);
  // The protocol TypeScript generator includes this sentinel alongside declared values.
  entries.push(['UNRECOGNIZED', -1]);
  return entries;
};
