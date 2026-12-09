# ADR: The Creator Hub assistant authors static content in the scene

- Status: Accepted
- Date: 2026-12-09

## Context

A Creator Hub scene has two places for content: the scene graph the editor owns
(`assets/scene/main.composite`, edited live in the inspector) and the TypeScript under `src/`.
Content in the scene graph shows in the editor, where the creator can see, move and tweak it;
content created in code appears only when the scene runs.

The in-app assistant reaches the scene graph through the scene MCP server
(`apps/creator-hub/packages/creator-hub/main/src/modules/scene-mcp.ts`). Each tool call is one
scene op: main serialises the ops, waits for the autosave after each mutation, and every
mutation is one undo step, one composite save and one reload of a running preview. Placing a
level of a hundred props took a `create_entity` call plus `set_component` calls per prop, so
assistants wrote a loop in `src/` instead, and the system prompt, which framed `src/` as the
assistant's domain, did not steer them back.

## Decision

- **Static, authored content goes in the scene graph.** Level and prop models, walls and
  floors, placed lights and sounds and spawn points go in through the scene tools. `src/` holds
  behaviour: systems, handlers, UI and the entities the scene spawns at runtime. Code reaches an
  authored entity by its name, through the generated `EntityNames` enum
  (`assets/scene/entity-names.ts`), and never recreates it. The assistant's system prompt
  (`main/src/modules/ai-prompt.ts`) states these rules.
- **`create_entities` adds a batch as one editor operation.** It takes up to 200 entries, each
  with an optional name, an optional parent (an existing entity id, or `{ entry }` for an earlier
  entry of the batch) and components by name, as `set_component` takes them. It is one scene op
  across the main → renderer → inspector bridge. The inspector checks every entry against the
  live engine first (parents, component names, a dry-run serialisation of each value) and
  creates nothing when one fails, naming it. It then adds the whole batch without ticking the
  engine and dispatches once, so the data layer receives one CRDT update: one transaction, one
  undo step, one composite save and one preview reload. Names are made unique the way
  `create_entity` makes them. The result lists the new ids and final names in input order.

## Consequences

- An assistant places a level in one call, and the creator undoes it in one step.
- The batch's all-or-nothing promise rests on the inspector's checks matching what applying an
  entry needs. Should an entry still fail while the batch is applied, the inspector removes the
  entities it already added and restores the root `Counter` the batch drew ids from, then reports
  the error naming that entry. The data layer adds no undo step for a transaction that leaves
  every value it touched as it found it, so the rolled-back batch leaves the undo stack as it was.
- The 200-entry cap bounds one call well inside the renderer's 5 s scene RPC timeout and
  main's 15 s scene op timeout; larger levels take several calls, each its own undo step.
- A component value that the schema serialises without error but the creator did not mean (a
  wrong field name, a string where a number goes) is accepted, as it is by `set_component`.
