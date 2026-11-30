import { z } from "zod";

import { getJSON } from "./client";

const About = z.object({ configurations: z.object({ networkId: z.number() }) });

const READ_TIMEOUT_MS = 3000;
const FAILURE_TTL_MS = 10_000;

let known: number | undefined;
let failedAt = 0;
let reading: Promise<number | undefined> | undefined;

/**
 * The Ethereum network the node works on, as its `/about` answers it.
 * @returns 1 for mainnet, 11155111 for sepolia, kept once read; undefined while the node can't tell. Requests
 *   arriving while a read is out wait for that read instead of starting their own.
 */
export async function nodeNetworkId(): Promise<number | undefined> {
  if (known !== undefined || Date.now() - failedAt < FAILURE_TTL_MS) return known;
  if (!reading) {
    reading = readNetworkId();
    void reading.finally(() => {
      reading = undefined;
    });
  }
  return reading;
}

async function readNetworkId(): Promise<number | undefined> {
  try {
    const about = await getJSON("/about", { signal: AbortSignal.timeout(READ_TIMEOUT_MS) });
    known = About.parse(about).configurations.networkId;
  } catch {
    failedAt = Date.now();
  }
  return known;
}
