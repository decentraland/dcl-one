import { ReelsEmpty, ReelsPage } from "@dcl/one-ui";

import { REELS_TITLE } from "../lib/reels-route";
import { homeMeta } from "../lib/social-meta";

export function meta() {
  return homeMeta(undefined, REELS_TITLE);
}

export default function ReelsIndex() {
  return (
    <ReelsPage title={REELS_TITLE}>
      <ReelsEmpty reason="photo" />
    </ReelsPage>
  );
}
