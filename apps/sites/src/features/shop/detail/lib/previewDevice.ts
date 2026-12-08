// The preview's device decision. The link is probed only when it is what is left to decide, and one probe per page load serves every preview on it.

import { measureDownlinkMbps } from "@web-core/connection-speed";

import { pickRenderer, type RendererDecision } from "./pickRenderer";

let link: Promise<number | null> | undefined;

function measuredLink(): Promise<number | null> {
  link ??= measureDownlinkMbps();
  return link;
}

export function decidePreviewDevice(decided: (decision: RendererDecision) => void): () => void {
  const first = pickRenderer();
  if (first.reason !== "optimistic-default") {
    decided(first);
    return () => {};
  }
  let live = true;
  void measuredLink().then((mbps) => {
    if (live) decided(pickRenderer(mbps));
  });
  return () => {
    live = false;
  };
}

export function resetMeasuredLinkForTests(): void {
  link = undefined;
}
