import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

// main.mts serves what this version's CLI (dist/cli.js) serves: its middleware, their order and
// their cache rules. A new version means reading that file again, carrying over what changed,
// then naming the new version here.
const FOLLOWED = "8.4.0";

it("main.mts follows the pinned @react-router/serve CLI", () => {
  const { dependencies } = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
  expect(dependencies["@react-router/serve"], "compare scripts/serve/main.mts with the new dist/cli.js, then update FOLLOWED").toBe(FOLLOWED);
});
