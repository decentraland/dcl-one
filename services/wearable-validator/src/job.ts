/** The validation job: one always-on process that claims the Builder's validation requests and posts their verdicts. */
import { resolve } from "node:path";
import { composeConfigProviders, createConfigComponent, createDotEnvConfigComponent } from "@well-known-components/env-config-provider";
import { createJsonLogComponent, createLogComponent } from "@well-known-components/logger";
import { createBuilderComponent } from "./adapters/builder.js";
import { createRendererComponent } from "./adapters/renderer.js";
import { createReviewer } from "./adapters/reviewer.js";
import { createReviewJob, visualRetryDelays } from "./logic/review-job.js";

const config = composeConfigProviders(createConfigComponent(process.env), await createDotEnvConfigComponent({ path: [resolve(import.meta.dirname, "../.env.default")] }));
// LOG_FORMAT=json: one JSON line per event, so the host's collector ships them unchanged
const logs = (await config.getString("LOG_FORMAT")) === "json" ? await createJsonLogComponent({ config }) : await createLogComponent({ config });
const renderer = await createRendererComponent({ config, logs });
// a host that cannot draw would leave every visual check unanswered and spend the requests' claims: it does not start
const probe = await renderer.probe();
if (!probe.ok) {
  logs.getLogger("job").error("the renderer cannot draw", { reason: probe.error ?? "unknown", ms: probe.ms });
  process.exit(1);
}
logs.getLogger("job").info("the renderer draws", { ms: probe.ms });
const job = createReviewJob({
  logs,
  builder: await createBuilderComponent({ config, logs }),
  renderer,
  reviewer: await createReviewer({ config, logs }),
  visualRetryDelaysMs: visualRetryDelays(await config.getString("VISUAL_RETRY_DELAYS_MS"))
});
// a stop finishes the item in hand and posts the verdict with the rest undecided, so the Builder frees the request
// after its backoff instead of waiting for the lease to lapse
process.once("SIGTERM", () => job.stop());
process.once("SIGINT", () => job.stop());
await job.run({ pollIntervalMs: ((await config.getNumber("POLL_INTERVAL_SECONDS")) ?? 60) * 1000 });
await renderer.stop();
process.exit(0);
