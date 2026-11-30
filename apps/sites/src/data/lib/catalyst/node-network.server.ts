import { z } from "zod";

import { getJSON } from "./client";

const About = z.object({
  configurations: z.object({ networkId: z.number() }),
  lambdas: z.object({ publicUrl: z.string().optional() }).optional(),
});

const READ_TIMEOUT_MS = 3000;
const FAILURE_TTL_MS = 10_000;
const KNOWN_TTL_MS = 600_000;

/** What the page needs from its node's `/about`: the chain it works on and the address it serves lambdas at. */
export type NodeAbout = { networkId: number; lambdasUrl?: string };

let known: NodeAbout | undefined;
let knownAt = 0;
let failedAt = 0;
let reading: Promise<NodeAbout | undefined> | undefined;

/**
 * What the node says about itself in `/about`.
 * @returns `networkId` 1 for mainnet, 11155111 for sepolia, and the `lambdas.publicUrl` it publishes, read again
 *   every ten minutes so a node that moved is noticed and kept meanwhile; undefined while the node can't tell.
 *   Requests arriving while a read is out wait for that read instead of starting their own.
 */
export async function nodeAbout(): Promise<NodeAbout | undefined> {
  if (known !== undefined && Date.now() - knownAt < KNOWN_TTL_MS) return known;
  if (Date.now() - failedAt < FAILURE_TTL_MS) return known;
  if (!reading) {
    reading = readAbout();
    void reading.finally(() => {
      reading = undefined;
    });
  }
  return reading;
}

async function readAbout(): Promise<NodeAbout | undefined> {
  try {
    const answer = await getJSON("/about", { signal: AbortSignal.timeout(READ_TIMEOUT_MS) });
    const about = About.parse(answer);
    known = { networkId: about.configurations.networkId, lambdasUrl: about.lambdas?.publicUrl };
    knownAt = Date.now();
  } catch {
    failedAt = Date.now();
  }
  return known;
}
