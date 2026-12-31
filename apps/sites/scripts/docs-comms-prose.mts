const apiUrl = "/docs/apis/apis/archipelago-workers/";
const connectorUrl = "/docs/contributor/communications/archipelago/";
const apiTitle = "Comms statistics and WebSocket API";
const apiAliasTitle = "Comms API reference link";
const connectorTitle = "Realm WebSocket connector";
const apiLink = `[${apiTitle}](${apiUrl})`;
const connectorLink = `[${connectorTitle}](${connectorUrl})`;

const titles = new Map([
  [apiUrl, apiTitle],
  ["/docs/apis/archipelago-workers/", apiAliasTitle],
  [connectorUrl, connectorTitle],
]);

export function commsDocTitle(url: string | null): string | undefined {
  return url === null ? undefined : titles.get(url);
}

const statisticsApi = [
  `# ${apiTitle}`,
  "In dcl-one, Catalyst serves the statistics API and the signed WebSocket connector. Pulse owns proximity clustering and the statistics population. Gatekeeper authorizes room assignments and issues LiveKit credentials.",
  "## Statistics",
  "Use the `archipelago-ea-stats` service subdomain or the `/archipelago-ea-stats` mount on the Catalyst API. Paths below are relative to that mount.",
  [
    "| Method and path | Returns |",
    "| --- | --- |",
    "| `GET /parcels` | Peer counts by parcel |",
    "| `GET /peers` and `GET /peers/:id` | Observed positions for peers or one peer |",
    "| `GET /islands` and `GET /islands/:id` | Island summaries or one island |",
    "| `GET /hot-scenes` | Scene activity with content metadata |",
    "| `GET /core-status` | Clustering discovery status |",
  ].join("\n"),
  "The `/comms` aliases also serve the parcel, peer, and island reads. The shared Catalyst API root exposes those reads under `/stats` as well. For example, use `/stats/peers` at the API root. Only observations from authenticated WebSocket sessions contribute peers to this view.",
  "## WebSocket connector",
  `Open the endpoint advertised by the realm. The primary Catalyst server accepts WebSocket upgrades at \`/ws\` and at \`/ws\` under the \`/archipelago-ea-ws-connector\` and \`/archipelago-ea-stats\` mounts. See the ${connectorLink} for the handshake and assignment messages.`,
].join("\n\n");

const catalystOwner: readonly (readonly [RegExp, string])[] = [
  [/^Ever felt curious/m, "This guide covers the separate `catalyst-owner` distribution. For dcl-one, follow the [local development guide](https://github.com/decentraland/dcl-one/blob/main/docs/development.md).\n\nEver felt curious"],
  [/^(> \.\/init\.sh)\n[\s\S]*?(?=^```)/m, "$1\n"],
];

const sceneInsights = "creator/sdk7/debugging/scene-insights.md";

const updates: Record<string, readonly (readonly [string | RegExp, string])[]> = {
  // The Explorer's budget: MAX_SCENE_PARTICLES and SMALL_EMITTER_PARTICLES in its particle_system crate.
  "creator/sdk7/3d-essentials/particle-system.md": [
    [
      "The engine enforces a per-scene particle budget and will automatically scale down emission rates across all active particle systems in the scene if the total particle count would exceed the limit. Plan your scenes accordingly:",
      [
        "The Bevy-based explorer gives each scene a budget, currently about 5000 live particles. It adds up what the scene's particle systems ask for: the particles that each system's `rate` × `lifetime` and bursts keep alive, up to its `maxParticles`. A system with `loop: false` emits its rate for one second only, and stops counting once its particles have died.",
        [
          "- Within the budget, every system emits exactly as configured.",
          "- Over the budget, every system that asks for more than 10 particles is reduced by the same factor, so that the scene holds about 5000. Both rates and bursts are scaled down, but a burst always emits at least one particle.",
          "- Systems that ask for 10 particles or fewer emit in full, unless they fill the budget on their own.",
        ].join("\n"),
        "The budget can change, so don't tune a scene to the exact number. Plan your scenes accordingly:",
      ].join("\n\n"),
    ],
    [
      "- Use `active` or `playbackState` to disable systems that are off-screen or out of range.",
      [
        "- Turn off systems that are off-screen or out of range with `active: false` or `PS_STOPPED`. A paused system (`PS_PAUSED`) still counts in full against the budget, even if it shows few or no particles.",
        "- Go easy on large particles close to the camera. On a weak GPU they cost far more than the same number of small ones.",
      ].join("\n"),
    ],
    [
      "The engine caps the number of maximum particles that are rendered at any given time to 1000. If you're emitting more particles than that, you may not be seeing all of them.",
      "Other explorers have their own limits. The Unity explorer lowers emission rates once more than 1000 particles are alive in the scene. For the mobile app, see [Lights and particles](/docs/creator/build-for-mobile/develop/optimize-performance/#lights-and-particles).",
    ],
  ],
  // Levels are made in this repository: `@dcl/sdk/levels` and the Creator Hub's level actions.
  "creator/scene-editor/interactivity/smart-items-advanced.md": [
    [
      /^- \*\*Spawn Entity\*\*.*$/m,
      [
        "$&",
        "- **Load Level**: Loads a level where the item is, in place of the one it loaded before. See [About loading levels](/docs/creator/scene-editor/interactivity/smart-items-advanced/#about-loading-levels).",
        "- **Unload Level**: Removes the level that the item loaded, with everything in it.",
      ].join("\n"),
    ],
    [
      /^## About click triggers$/m,
      [
        "## About loading levels",
        "A level is a group of items that you make once and place as many times as you want, such as a room or an enemy. Use a **Load Level** action to bring one into the scene while it's running, for example to replace one room of a game with the next.",
        "Levels are experimental. To see them, turn on **Levels** under **Experimental** in the settings of the Creator Hub. The scene needs a version of `@dcl/sdk` that includes `@dcl/sdk/levels`.",
        "A **Load Level** action has two fields:",
        "- **Level**: The level to load. Pick from the levels of your scene.\n- **Visible to**: **Everyone** loads it for all players, and those who arrive later see it too. **Only the player who triggers it** loads it for that player alone, and the others see no change.",
        "The level appears at the position of the item with the action, and turns, scales and moves with it. An invisible item works well for this. An item has one level at a time: loading another one takes its place, and loading the same one again changes nothing. **Unload Level** removes it, along with what its scripts and smart items made.\n\nA player's own level hides the one that everyone has at that item, for that player only. It stays in front if somebody then loads another level for everyone. **Unload Level** first removes the player's own level, and the player then sees what everyone has there. Without a level of their own, it removes the one for everyone. The hidden level goes on running, so you can still hear its sounds.",
        "Smart items and scripts inside a level start when it's loaded. Each copy has its own actions, triggers, states and counters.\n\n> [!WARNING]\n> **📔 Note**: In a scene with an [authoritative server](/docs/creator/sdk7/networking/authoritative-servers/), players can't share levels. Use **Only the player who triggers it** there.",
        "> [!NOTE]\n> **💡 Tip**: To load levels from code instead, see [Load and unload levels](/docs/creator/sdk7/architecture/composites/#load-and-unload-levels).",
      ].join("\n\n") + "\n\n\n$&",
    ],
  ],
  "creator/sdk7/architecture/composites.md": [
    [
      /^## Related pages$/m,
      [
        "## Load and unload levels",
        "A level is a group of entities that you make once in the Creator Hub and place as many times as you want. Its original is in `assets/levels`. Use `levels` to load and unload them while the scene runs. Players share what is loaded by default, and those who arrive later see the same.",
        "Levels are experimental. They need a version of `@dcl/sdk` that includes `@dcl/sdk/levels`.\n\n> [!WARNING]\n> **📔 Note**: In a scene with an [authoritative server](/docs/creator/sdk7/networking/authoritative-servers/), players can't share levels. Use `shared: false` there, which loads a level for one player.",
        "### A place for one level at a time",
        "Use `levels.slot()` for the part of a scene that changes for everyone, such as the current stage of a game:",
        "```ts\nimport { levels } from '@dcl/sdk/levels'\n\nexport function main() {\n  const stage = levels.slot('stage', {\n    initial: 'Forest',\n    position: { x: 8, y: 0, z: 8 }\n  })\n\n  // Later, for example when the players win\n  stage.load('Castle')\n\n  // Leaves the place empty\n  stage.unload()\n}\n```",
        "The name of the slot is the same for every player, so call `levels.slot()` from code that every player runs, such as `main()`. Loading the level that is already there does nothing. A name that isn't a level of the scene throws an error that lists the ones there are.",
        "What `main()` loads right away is only a starting point: a player who arrives later keeps what the others have loaded since.",
        "### Copies made during play",
        "Use `levels.spawn()` to add a copy each time, for example for each enemy:",
        "```ts\nimport { Transform } from '@dcl/sdk/ecs'\nimport { levels } from '@dcl/sdk/levels'\n\nconst enemy = levels.spawn('Enemy', { position: { x: 4, y: 0, z: 4 } })\n\n// Moves the copy, for everyone\nTransform.getMutable(enemy.entity).position.x = 6\n\nenemy.unload()\n```",
        "Each call makes a copy that all players see. Code that every player runs, such as `main()`, makes one for each player, so spawn from code that runs for one of them, such as the handler of a click. To remove a copy use `unload()`, and not `engine.removeEntity()`.",
        "### Options",
        "| Option | What it does |\n| --- | --- |\n| `position`, `rotation`, `scale` | Where the level stands. |\n| `parent` | The entity it hangs from. For a level that players share, every player must have the parent: use an entity shared with `syncEntity`. A shared slot can also hang from an entity made in the Creator Hub, or from a part of the level whose script makes the slot. To move such a slot for everyone, move its parent: moving `slot.entity` only shows to the player whose code does it. |\n| `shared` | `false` loads it only for this player. `true` by default. |\n| `initial` | For a slot: the level that is there until somebody loads another. |",
        "### Scripts",
        "The scripts of a level start when it loads. A script can have a `stop()` method, which runs when the level is unloaded. Entities, systems, timers and handlers of clicks, triggers, component changes and players who enter or leave go away with the level.",
        "> [!WARNING]\n> **📔 Note**: This doesn't cover what a script makes after an `await`, nor handlers of messages, such as those of a `MessageBus`. Remove those things in `stop()`.",
        "$&",
      ].join("\n\n"),
    ],
  ],
  // Hosted lifecycle logs, persistent quotas and pod metrics are specific to Scene Insights on ONE.
  [sceneInsights]: [
    [
      "`executionId` identifies a server run; `entityId` identifies the deployed scene version. A new execution can mean an idle stop/start, a rollout, or a crash. Check surrounding logs before concluding that it crashed.",
      "`executionId` identifies a server run; `entityId` identifies the deployed scene version. A new execution can mean an idle stop/start, a rollout, or a crash. Check surrounding logs before concluding that it crashed.\n\nWhen lifecycle logging is enabled, use `npx sdk-commands scene-insights logs --source engine --query \"[scene controller]\"` to find pod starts, stops, redeployments and failures. A restart summary includes the restart count and the latest known cause, such as a memory limit. The first report can include restarts from before logging was enabled. Several restarts can share one summary. A node drain, eviction or manual deletion can remove a pod before the controller sees its final state. Delivery failures and quota limits can also leave gaps.",
    ],
    [
      "| Daily scene log quota | Soft cap of 500,000 lines or 128 MiB per server process; resets at 00:00 UTC |",
      "| Daily scene log quota | Where enabled, 500,000 lines, 128 MiB of log text and 128 MiB of metadata per scene, resetting at 00:00 UTC |",
    ],
    [
      "Daily quota counters are kept in memory. A server-process restart or a scene moving to another replica also resets its counters, so the daily quota is an approximate cap across such changes.",
      "On deployments with collector quotas, usage follows the scene across restarts and redeployments. Where controller logging is enabled, its records count toward the same daily limits. Reaching any limit can prevent further logs from being stored.",
    ],
    [
      "Rate limits and daily quotas drop excess logs; dropped lines cannot be retrieved later. Engine warning messages report drops and quota resets. Reaching the daily quota stops additional log persistence until the reset; the scene keeps running. Reduce repeated per-frame logging so useful messages fit within the budget.",
      "Rate limits and daily quotas drop excess logs; dropped lines cannot be retrieved later. Check the engine logs for `Rate limit: dropped` warnings to see how many lines and bytes the supervisor discarded. The scene keeps running after reaching the daily quota. Reduce repeated per-frame logging so useful messages fit within the budget.",
    ],
    [
      "npx sdk-commands scene-insights metrics mem.heap_used --from 2h --step 60 --json",
      [
        "npx sdk-commands scene-insights metrics mem.heap_used --from 2h --step 60 --json",
        "npx sdk-commands scene-insights metrics pod.cpu_percent --from 2h --step 60 --json",
        "npx sdk-commands scene-insights metrics pod.memory_bytes --from 2h --step 60 --json",
      ].join("\n"),
    ],
    [
      "`--step` sets the bucket size in seconds. Available metrics depend on the engine version and scene activity. Metric discovery and `executions` default to the last 24 hours. Use `--execution EXECUTION_ID` on a metric series to isolate a run.",
      [
        "`--step` sets the bucket size in seconds. Available metrics depend on the engine version and scene activity. Check `metrics --json` first because some deployments omit `pod.*`. Metric discovery and `executions` default to the last 24 hours. Use `--execution EXECUTION_ID` on a metric series to isolate a run.",
        "",
        "A pod is the group of containers that runs your scene's engine and its supervisor together. The supervisor manages the engine and forwards logs and metrics.",
      ].join("\n"),
    ],
    [
      "| `mem.heap_used`, `mem.heap_limit`, `mem.external_bytes` | JavaScript heap use, heap ceiling, and V8 external memory |",
      [
        "| `mem.heap_used`, `mem.heap_limit`, `mem.external_bytes` | JavaScript heap use, heap ceiling, and V8 external memory |",
        "| `pod.cpu_percent` | Average CPU usage across the pod over the previous two minutes, as a percentage of one core |",
        "| `pod.memory_bytes` | Estimated active memory across the pod in bytes (the working set), including memory outside the JavaScript heap |",
      ].join("\n"),
    ],
    [/^\| `comms.msgs_out`.*$/m, "$&\n| `comms.msgs_dropped` | Messages not sent: binary messages over the size limit, and binary messages or topic publishes past the per-tick send budget or with the tick's RPC queue full |"],
    [
      "CPU metrics do not measure the entire server, and memory metrics are not the process's total memory or container limit. Compare the same execution, time window, and workload before diagnosing a leak or performance problem.\n\nGauges return `avg` and `max` per bucket. Sums return `sum` and a per-second `rate`. A `null` point means no stored sample, not zero usage; idle scenes, delays, and collection failures can all cause gaps.",
      [
        "Use `cpu.*` for the scene execution thread and `mem.*` for JavaScript memory. Use `pod.*` for total usage across both containers. None of these metrics reports a container's memory limit. Compare the same execution, time window, and workload before diagnosing a leak or performance problem.",
        "",
        "Gauges return `avg` and `max` per bucket. Sums return `sum` and a per-second `rate`. A `null` point means no sample was stored. Only a measured zero indicates zero usage. Idle scenes, delays, and collection failures can cause gaps.",
        "",
        "### Reading pod metrics",
        "",
        "- Use `--step 60` or higher. For a two-hour range, the default step is about 24 seconds. A bucket that short can fall between samples and appear empty.",
        "- The first CPU point needs two samples and can take a minute or more to appear. Short executions can end before any `pod.*` sample arrives.",
        "- Even `max` for `pod.cpu_percent` is the highest two-minute average in the bucket. It can hide short spikes and include activity before the selected range.",
        "",
        "### How buckets combine samples",
        "",
        "Metric queries include samples at the start of the time range and exclude samples exactly at the end. If executions overlap during a deployment, each execution with samples contributes equally to the gauge average. The maximum is the highest sample across those executions.",
        "",
        "Each delta reports a whole sampling window at its end. Rates divide the bucket sum by the full step, including at the edges. With `--step 60`, 30 log lines give 0.5 lines per second even if the range covers only 15 seconds of the bucket.",
        "",
        "Log and execution searches include records at the end time. An execution seen only at that instant can therefore have an empty metric series. The metric catalog and series omit cumulative sums. A cumulative-only metric returns `type: null` and no points.",
      ].join("\n"),
    ],
  ],
  "apis/README.md": [
    [/^\| Archipelago Workers.*$/m, `| ${apiLink} | Room signaling and statistics | Catalyst WebSocket sessions, peer and island reads, and hot scenes |`],
  ],
  "apis/apis/archipelago-workers/README.md": [[/^# Archipelago Workers\s*$/, statisticsApi]],
  "apis/archipelago-workers/README.md": [[/^# Archipelago Workers\s*$/, `# ${apiAliasTitle}\n\nSee the ${apiLink} reference for endpoints and client behavior.`]],
  "contributor/architecture/catalyst.md": [
    [/^## Archipelago Workers \(Comms\)\n[\s\S]*?(?=^\*\*\*$)/m,
      `<span id="archipelago-workers-comms"></span>\n\n## Catalyst communications\n\nEvery \`catalyst serve\` process runs Gatekeeper’s room policy and token routes and exposes the read-only statistics API. The primary also runs the signed ${connectorLink} and Gatekeeper’s island subscriber. Gatekeeper issues LiveKit credentials for the connector to deliver. The separate \`catalyst pulse\` process synchronizes avatars, clusters nearby players, and owns the statistics population.\n\nSee the ${apiLink} reference.\n\n`],
  ],
  "contributor/architecture/infrastructure.md": [
    ["* Archipelago Workers - Default voice", "* Catalyst Gatekeeper - LiveKit access for island and other voice rooms"],
    [/^\| Archipelago\s+\| Position updates \|$/m, "| Pulse and Catalyst | Cluster updates, cluster lookups, and statistics snapshots |"],
  ],
  "contributor/architecture/services.md": [
    ["Decentraland's backend is composed of distributed microservices organized into logical layers:", "The backend exposes the following groups of APIs. In dcl-one, Catalyst serves multiple API areas from a shared process."],
    ["* Archipelago Workers - Provides island/cluster data", "* Pulse - Provides cluster updates and statistics snapshots"],
    ["* Aggregates Archipelago statistics", "* Reads Catalyst's communications statistics"],
    [/^### Archipelago Workers\n[\s\S]*?(?=^\*\*\*$)/m,
      `<span id="archipelago-workers"></span>\n\n### Pulse and Catalyst communications\n\nPulse runs as \`catalyst pulse\` and synchronizes avatars over ENet or WebTransport. It clusters nearby players and sends cluster changes and statistics to Catalyst over NATS.\n\nThe primary \`catalyst serve\` runs the signed ${connectorLink}. Gatekeeper checks room access and sends LiveKit assignments through that connector. Each \`catalyst serve\` exposes read-only statistics.\n\nSee the ${apiLink} reference.\n\n`],
    ["* Archipelago Stats - Real-time user counts per scene", "* Catalyst communications statistics - Scene activity and peer counts"],
    ["* Archipelago - Queries online status and locations", "* Catalyst communications - Supplies Pulse topology for friends' online status and can supply peer reads for the community online filter"],
    ["* **Archipelago** - Routes position updates between islands", "* **Pulse and Catalyst** - Exchange cluster updates, cluster lookups, and statistics over NATS"],
    ["| Realm Provider        | Catalyst, Archipelago Stats    | All clients                    |", "| Realm Provider        | Catalyst APIs                  | All clients                    |"],
    ["| Archipelago Workers   | NATS, LiveKit                  | Realm Provider, Places         |", "| Pulse                 | NATS, Catalyst room authority  | Explorer, Catalyst             |"],
    ["| Social Service        | Catalyst, NATS, Archipelago    | Clients                        |", "| Social Service        | Catalyst, NATS                 | Clients                        |"],
    ["| Places                | Catalyst, Archipelago, Comms   | Clients                        |", "| Places                | Catalyst content and comms     | Clients                        |"],
  ],
  "contributor/catalyst/glossary.md": [
    [/^### Lighthouse\n\nThe \[Lighthouse\].*\nMain responsibilities were to determine which are the candidates.*\n\n/m, ""],
    [/^The \[BFF\].* replacing the Lighthouse\.$/m, "A backend for frontend exposes APIs tailored to a particular client."],
    [/^### Archipelago Service\n\n[^\n]+/m, `<span id="archipelago-service"></span>\n\n### Realm WebSocket connector\n\nThe signed ${connectorLink} in the primary Catalyst API delivers Gatekeeper room assignments. The \`archipelago:\` adapter prefix identifies its compatibility protocol. Pulse groups nearby players into islands.`],
  ],
  "contributor/communications/README.md": [[`[archipelago](${connectorUrl})`, connectorLink]],
  "contributor/communications/main-realm.md": [
    [/^Decentraland has as many realms.*$/m, "MAIN is the shared realm players can join while fetching content from different Catalyst nodes."],
    [/^<img src="\/docs\/contributor\/\.gitbook\/assets\/main-realm\.webp" width="800"\/>\n\n/m, ""],
    [/^The \[realm provider\].*$/m, "Read the selected realm’s `/about` response to discover its content and communications endpoints. The [realm description contract](https://adr.decentraland.org/adr/ADR-110) describes how those endpoints are advertised."],
    [/^The MAIN communications service is accessed.*$/m, `In dcl-one, Pulse handles player movement and clustering. The primary Catalyst API serves the signed ${connectorLink}, which delivers Gatekeeper’s assignments for [LiveKit rooms](/docs/contributor/communications/transport-types/livekit/). The ${apiLink} reference lists the compatible statistics routes.`],
    [/^\[NATS\]\(https:\/\/nats\.io\/\) functions as a broadcasting system.*\n\n/m, ""],
    [/^The Archipelago stats service shares the same API implementation.*\n\n/m, ""],
    [/^The \[LiveKit\].* Cloud platform.*\n\n/m, ""],
    [/^The fundamental concept derived from the MAIN realm.*(?:\n\n|\n?$)/m, ""],
  ],
  "contributor/communications/overview.md": [
    [/^Since most of this functionality[\s\S]*?(?=^## Connections)/m, [
      "Pulse synchronizes avatar movement and groups nearby players into temporary clusters called islands. Gatekeeper controls room access and issues LiveKit credentials. The signed WebSocket connector delivers those assignments to clients.",
      '<span id="lifecycle"></span>\n\n## Client Life-cycle',
      `1. Read the realm’s \`/about\` response to discover its communications adapter.\n2. If the realm advertises the signed ${connectorLink}, connect and authenticate. Explorer also connects to Pulse for avatar synchronization.\n3. Use the transport URI in the assignment to join the island’s media room.\n4. Process later assignments as the selected room changes. Close the connections when the session ends.`,
      "",
    ].join("\n\n")],
    ["Comms connections are mainly websocket-based, although some transports may use other strategies.", "The realm connector uses WebSocket. Pulse uses ENet or WebTransport. LiveKit transports media over WebRTC."],
    [/^Islands are highly dynamic[\s\S]*?(?=^## Messages)/m, `An island is a temporary proximity group. Pulse updates membership as players move. Gatekeeper maps assignments to rooms and the connector supplies the URI needed to join. See the ${connectorLink} for the assignment flow.\n\n`],
    [`[Archipelago](${connectorUrl})`, connectorLink],
  ],
  "contributor/communications/archipelago.md": [
    [/^Archipelago is the realm service[\s\S]*?(?=^## Connecting)/m, "The primary Catalyst API serves a signed WebSocket connector for realm signaling. Pulse clusters players, and Gatekeeper authorizes assignments and issues the room credentials sent over the connector. The adapter prefix `archipelago:` identifies the compatible protobuf protocol.\n\n"],
    [/^To begin, clients must open[\s\S]*?(?=^## Authenticating)/m, "Read `comms.adapter` in the realm’s `/about` response and use the advertised WebSocket URL. For example, `archipelago:archipelago:wss://realm.example/ws` advertises `wss://realm.example/ws`. By default, clients have 10 seconds after opening the socket to send `ChallengeRequestMessage`, then 60 seconds after receiving the challenge to send `SignedChallengeMessage`.\n\nA realm may instead advertise a fixed transport through `comms.fixedAdapter`. In that case, use that transport directly.\n\n"],
    ["After opening a connection to Archipelago, clients must begin by requesting and signing a challenge from the service to verify their identity.", "After opening the socket, request and sign a challenge to verify your identity."],
    ["If the signature is successfully verified by the service, the client is authenticated and will receive a [`WelcomeMessage`](#welcomemessage).", "The connector sends a [`WelcomeMessage`](#welcomemessage) after verifying the signed challenge and admitting the session."],
    [/^```mermaid\nsequenceDiagram\n    participant Client\n    participant Archipelago\n[\s\S]*?^```/m, [
      "```mermaid",
      "sequenceDiagram",
      "    participant Client",
      "    participant Connector",
      "    Client->>Connector: ChallengeRequestMessage",
      "    Connector->>Client: ChallengeResponseMessage",
      "    Client->>Connector: SignedChallengeMessage",
      "    Connector->>Client: WelcomeMessage",
      "```",
    ].join("\n")],
    [/^During their session, clients must periodically send[\s\S]*?(?=^## Getting Island Assignments)/m, "The connector accepts [`Heartbeat`](#heartbeat-message) position reports from an authenticated socket. These reports feed the compatibility statistics view and can provide position or room intent to Pulse. Explorer also sends movement updates over its separate Pulse connection. WebSocket ping and pong frames maintain the transport connection.\n\n"],
    ["Shortly after the first heartbeat, Archipelago will send the client their first [`IslandChangedMessage`][IslandChangedMessage].", "After authentication, the connector announces the session to Gatekeeper. It sends an [`IslandChangedMessage`][IslandChangedMessage] when a room assignment is available."],
    [/^During the session, Archipelago may send[\s\S]*?(?=^Clients must listen)/m, "The connector can send a new assignment when the selected room changes or refreshed credentials are available.\n\n"],
    ["their Ethereum address (i.e. their public key)", "their Ethereum address"],
    ["Sent by the client at regular intervals (typically once per second), to update Archipelago on their position and/or request an island assignment.", "Clients can send this message periodically to report their position to the connector."],
    ["The first `Heartbeat` message a client sends is quickly followed by an [`IslandChangedMessage`](#islandchangedmessage) from Archipelago. Subsequent updates, however, are independent of island assignments. Clients should not expect a `Heartbeat` to be responded.", "Assignments arrive asynchronously. An individual `Heartbeat` has no corresponding acknowledgement."],
    ["| The ID of an island the client would like to be assigned to |", "| Realm hint for the position update |"],
    [/^When the `desired_room` parameter is included.*$/m, "Catalyst interprets `desired_room` as a realm hint. Gatekeeper still applies room access policy."],
    ["Description.\n\n| Field", "| Field"],
    [/\| `peers`[^\n]+/, "| `peers`          | `map<string, Position>` | Peer positions, when the assignment includes them |"],
    [/^Clients that receive an `IslandChangedMessage` should end.*$/m, "Use `conn_str` to join the assigned room. Keep a healthy connection when an update refers to the same room."],
    [/^The `peers` field contains.*$/m, "The protobuf schema defines the `peers` field. Use the appropriate room or Pulse transport for ongoing player updates."],
    ["Sent by Archipelago in response to a [`ChallengeRequestMessage`](#challengerequestmessage)", "The connector sends this in response to a [`ChallengeRequestMessage`](#challengerequestmessage)."],
    ["Whether an existing connection for this user's key", "Whether the connector already has a session for the requested wallet address"],
    ["Sent by Archipelago after successful authentication.", "The connector sends this after successful authentication."],
    ["Sent by Archipelago when the client is (re)assigned to an island.", "The connector sends this when it has an assignment for the client."],
    ["Sent by Archipelago before closing a connection.", "The connector can send this before closing the session."],
    ["Archipelago's reason for closing the connection", "The reason the connector closed the connection"],
    [/^Sent by Archipelago when a peer is (assigned to|removed from) the client's island\.$/gm, "This message is defined by the compatibility schema. Catalyst sends room assignments through `IslandChangedMessage`."],
    [/^(## (?:Connecting|Authenticating)) \{#[a-z]+\}$/gm, "$1"],
    [/^(#{2,3} .+?) \{#([\w-]+)\}$/gm, '<span id="$2"></span>\n\n$1'],
  ],
  "contributor/communications/transport-types/livekit.md": [
    [/^The \[LiveKit\].*$/m, `Use the [LiveKit](https://livekit.io/) transport when the ${connectorLink} supplies a LiveKit connection string or when the realm advertises LiveKit as its fixed transport.`],
    [`generated by [Archipelago](${connectorUrl}) when the client authenticates`, "issued by Gatekeeper for a room the client may join"],
    ["provided by Archipelago is already verified and authorized", "carries authorization to join the room"],
  ],
  "contributor/communications/transport-types/websocket.md": [
    [/^The websocket transport is one.*$/m, "The `ws-room:` WebSocket transport relays messages in a room. Use it when the realm supplies a `ws-room:` connection string."],
    [`from [Archipelago](${connectorUrl})`, `from the ${connectorLink}`],
  ],
  "contributor/communications/transport-types/signed-login.md": [
    [/^The Signed Login transport.*$/m, "The Signed Login transport lets a server choose a room for a client through an HTTP endpoint."],
  ],
  "contributor/tutorials/getting-started.md": catalystOwner,
  "contributor/tutorials/how-to-run-a-catalyst.md": catalystOwner,
  "player/decentraland-in-world/overview.md": [["and it's archipelago of off-map Worlds", "and its off-map Worlds"]],
};

// A metric name still identifies the same row or example if its description or options change.
function metricLineKey(line: string): string {
  return line.match(/^(?:\| `[a-z_.]+` \||npx sdk-commands scene-insights metrics [a-z_.]+)/)?.[0] ?? line;
}

export function updateCommsDocs(source: string, markdown: string): string {
  // An upstream addition can leave the insertion anchor intact. Check the original lines
  // before inserting commands, metric rows or explanatory paragraphs a second time.
  const original = source === sceneInsights ? new Set(markdown.split("\n").map(metricLineKey)) : undefined;
  for (const [before, after] of updates[source] ?? []) {
    if (original) {
      const retained = typeof before === "string" ? before.split("\n") : [];
      for (const line of after.split("\n")) {
        if (line && line !== "$&" && !retained.includes(line) && original.has(metricLineKey(line))) {
          throw new Error(`[docs-content] upstream already contains this line in ${source}: ${line}`);
        }
      }
    }
    const revised = typeof before === "string" ? markdown.replaceAll(before, after) : markdown.replace(before, after);
    if (revised === markdown) {
      throw new Error(`[docs-content] comms prose rule did not match in ${source}: ${before}`);
    }
    markdown = revised;
  }
  return markdown;
}
