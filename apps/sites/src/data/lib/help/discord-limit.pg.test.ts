import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { Pool } from "pg";
import { expect, it } from "vitest";
import { bucket } from "./discord-limit.server";

const adminUrl = process.env.CATALYST_TEST_DATABASE_URL;

it.skipIf(!adminUrl)("spends one Discord budget across independent PostgreSQL connections", async () => {
  const name = `sites_discord_test_${randomBytes(6).toString("hex")}`;
  const admin = new Pool({ connectionString: adminUrl, max: 1 });
  const url = new URL(adminUrl!);
  url.pathname = "/" + name;
  const replicas = [1, 2].map(() => new Pool({ connectionString: url.href, max: 1 }));
  try {
    await admin.query(`CREATE DATABASE ${name}`);
    await replicas[0].query(readFileSync(new URL("../../../../../../schemas/60_ops.sql", import.meta.url), "utf8"));
    await replicas[1].query("SELECT 1");
    for (const [scope, capacity, refill] of [["sites-discord-verify", 5, 120_000], ["sites-discord-invite", 10, 12_000]] as const) {
      const limits = replicas.map((pool) => bucket(scope, capacity, refill, () => pool));
      const results = await Promise.all(limits.flatMap((allow) => Array.from({ length: capacity }, () => allow("same"))));
      expect(results.filter(Boolean)).toHaveLength(capacity);
    }
  } finally {
    await Promise.all(replicas.map((pool) => pool.end()));
    try {
      await admin.query(`DROP DATABASE IF EXISTS ${name}`);
    } finally {
      await admin.end();
    }
  }
});
