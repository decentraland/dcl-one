import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, it, expect } from "vitest";

import {
  MIRRORED_ROWS_WAIT_FOR_A_PASS,
  buildWhere,
  buildListQuery,
  buildCountQuery,
  buildPlaceQuery,
} from "./db-query";
import { placeFromDbRow } from "./db-row";
import { mapPlace } from "./places/index";

// The node's place projection (place_columns), read from its source so the two cannot drift apart.
const NODE_ROWS = readFileSync(
  fileURLToPath(new URL("../../../../../../services/catalyst/explore/src/places/rows.rs", import.meta.url)),
  "utf8",
);

describe("db places counts match the node's places API", () => {
  it("favorites, likes, dislikes, like_rate and like_score are projected exactly as rows.rs place_columns does", () => {
    for (const column of ["favorites", "likes", "dislikes", "like_rate", "like_score"]) {
      const node = NODE_ROWS.match(new RegExp(`^\\s*(.*place_interaction_counts.* AS ${column}),$`, "m"))?.[1];
      expect(node, `rows.rs projects ${column} from the interaction counts`).toBeDefined();
      // The node reads the explore.place_indexed view; sites reads explore.place, unaliased.
      const sites = node!.replaceAll("place_indexed.", "place.");
      for (const query of [buildPlaceQuery("p").text, buildListQuery({}).text]) {
        expect(query).toContain(sites);
        expect(query).toMatch(/ FROM explore\.place WHERE /);
      }
    }
  });

  it("owner is projected exactly as rows.rs place_columns does", () => {
    const node = NODE_ROWS.match(/^\s*(.* AS owner),$/m)?.[1];
    expect(node, "rows.rs projects owner").toBeDefined();
    for (const query of [buildPlaceQuery("p").text, buildListQuery({}).text]) {
      expect(query).toContain(`${node},`);
      expect(query).not.toContain("creator_address AS owner");
    }
  });

  it("the owner filter is the node's, over the expression explore.place_owner_idx indexes", () => {
    const repo = (path: string) =>
      readFileSync(fileURLToPath(new URL(`../../../../../../${path}`, import.meta.url)), "utf8");
    const filter = repo("services/catalyst/explore/src/places/query.rs").match(
      /let mut owner_clause = format!\("(.*) = \$\{idx\}"\);/,
    )?.[1];
    expect(filter, "query.rs filters by owner").toBeDefined();
    const indexed = repo("schemas/10_explore.sql").match(
      /^CREATE INDEX place_owner_idx ON explore\.place \((.*)\);$/m,
    )?.[1];
    expect(indexed, "10_explore.sql indexes the filtered expression").toBe(filter);
    // The served owner and the filtered one are one expression, so a filter finds what a read shows.
    expect(NODE_ROWS).toContain(`${filter} AS owner,`);

    const where = buildWhere({ owner: " 0xABCdef " });
    expect(where.clause).toContain(`${filter} = $1`);
    expect(where.values).toEqual(["0xabcdef"]);
    for (const query of [buildListQuery({ owner: "0xABC" }), buildCountQuery({ owner: "0xABC" })]) {
      expect(query.text).toContain(`${filter} = $1`);
      expect(query.values[0]).toBe("0xabc");
    }
  });

  it("a list waits for the places mirror's first complete pass as the node's does", () => {
    const copies = readFileSync(
      fileURLToPath(new URL("../../../../../../services/catalyst/explore/src/copies.rs", import.meta.url)),
      "utf8",
    );
    const local = copies.match(/macro_rules! local_place \{\s*\(\) => \{\s*"([^"]+)"/)?.[1];
    expect(local, "copies.rs names a place of this node's own").toBeDefined();
    expect(MIRRORED_ROWS_WAIT_FOR_A_PASS).toContain(local!.slice(1, -1));
    for (const query of [buildListQuery({}).text, buildCountQuery({ search: "music" }).text]) {
      expect(query).toContain(MIRRORED_ROWS_WAIT_FOR_A_PASS);
    }
    // The detail read is an object: a mirrored place is served whatever the pass.
    expect(buildPlaceQuery("p").text).not.toContain("mirror_state");
  });

  it("the detail query reads one place by its bound id", () => {
    expect(buildPlaceQuery("3ca25728")).toMatchObject({ values: ["3ca25728"] });
    expect(buildPlaceQuery("3ca25728").text).toMatch(/ FROM explore\.place WHERE id = \$1$/);
  });
});

describe("db places query builders (faithful to catalyrst-places SQL)", () => {
  it("no filters: disabled-only WHERE, the served like_score order, default paging; limit clamps to 0..100 and offset floors", () => {
    const q = buildListQuery({});
    expect(q.text).toContain("WHERE disabled IS FALSE");
    expect(q.text).toContain("ORDER BY like_score DESC NULLS LAST, deployed_at DESC, id ASC LIMIT 100 OFFSET 0");
    expect(q.text).not.toMatch(/ORDER BY.*raw->>'like_score'/);
    expect(q.text).toContain("LIMIT 100 OFFSET 0");
    expect(q.values).toEqual([]);

    expect(buildListQuery({ limit: 999 }).text).toContain("LIMIT 100");
    expect(buildListQuery({ limit: -5 }).text).toContain("LIMIT 0");
    expect(buildListQuery({ offset: 40 }).text).toContain("OFFSET 40");
  });

  it("categories bind as an array overlap ($1) and the count query mirrors the WHERE without paging/order", () => {
    expect(buildWhere({ categories: "music" }).clause).toContain(
      "categories && $1",
    );
    expect(buildWhere({ categories: "music" }).values).toEqual([["music"]]);
    expect(buildWhere({ categories: ["music", "art"] }).values).toEqual([
      ["music", "art"],
    ]);

    const q = buildCountQuery({ categories: "art" });
    expect(q.text).toMatch(/^SELECT count\(\*\)/);
    expect(q.text).toContain("categories && $1");
    expect(q.text).not.toMatch(/LIMIT|ORDER BY/);
    expect(q.values).toEqual([["art"]]);
  });

  it("search >=3 chars -> FTS+ILIKE clause + rank prefix; term bound 3x", () => {
    const q = buildListQuery({ search: "plaza" });
    expect(q.text).toContain("plainto_tsquery('english', $1)");
    expect(q.text).toContain("title ILIKE $2 OR description ILIKE $2");
    expect(q.text).toContain("ts_rank_cd(");
    expect(q.values).toEqual(["plaza", "%plaza%", "plaza"]);
  });
});

describe("placeFromDbRow + mapPlace on a Postgres-style row", () => {
  it("preserves an unknown player count in the card, keeps it not live, and normalizes a null title", () => {
    const row = {
      id: "abc",
      title: "Genesis Plaza",
      description: null,
      image: "https://x/i.png",
      owner: null,
      creator_address: "0x1",
      positions: ["0,0"],
      base_position: "0,0",
      contact_name: "DAO",
      content_rating: "T",
      disabled: false,
      deployed_at: new Date(),
      favorites: 10,
      likes: 5,
      dislikes: 1,
      categories: ["social"],
      tags: [],
      highlighted: true,
      highlighted_image: null,
      world: false,
      world_name: null,
      user_count: 3,
      user_visits: 100,
      like_rate: 0.834,
      like_score: 0.7,
    };
    const place = placeFromDbRow(row);
    expect(place.user_count).toBe(3);
    expect("content_rating" in place).toBe(false);
    expect("like_score" in place).toBe(false);
    expect(mapPlace(place)).toMatchObject({
      title: "Genesis Plaza",
      players: 3,
      live: true,
      rating: 83,
      coords: "0,0",
      featured: true,
      creator: "DAO",
    });

    const card = mapPlace(
      placeFromDbRow({
        id: "x",
        base_position: "1,1",
        user_count: null,
        like_rate: null,
      }),
    );
    // Missing occupancy is unknown; PlaceCard displays an em dash rather than claiming an empty scene.
    expect(card.players).toBeNull();
    expect(card.live).toBe(false);
    expect(card.title).toBe("");
    expect(card.rating).toBe(0);
  });
});
