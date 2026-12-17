import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { rendererUser } from "../src/adapters/renderer.js";

describe("rendererUser", () => {
  it("runs the renderer as another user only when the job runs as root", () => {
    assert.deepEqual(rendererUser(undefined, 0), { uid: 1000, gid: 1000 });
    assert.deepEqual(rendererUser("1001:1002", 0), { uid: 1001, gid: 1002 });
    assert.equal(rendererUser("1001:1002", 1000), undefined);
  });

  it("refuses a malformed user and root", () => {
    assert.throws(() => rendererUser("renderer", 0), /uid:gid/);
    assert.throws(() => rendererUser("0:0", 0), /must not be root/);
  });
});
