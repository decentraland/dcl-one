import "@dcl/one-ui/foundations/colors/colors.css";
import "@dcl/one-ui/foundations/spacing/spacing.css";
import { createRoot } from "react-dom/client";
import { CommunityEventsList, CommunityMembersList, CommunitySections, type CommunityListMore } from "@dcl/one-ui";

document.body.style.margin = "0";

// Thirty members overflow the column at every window height the test uses.
const members = Array.from({ length: 30 }, (_, index) => ({
  address: `0x${String(index).padStart(40, "0")}`,
  name: `Member ${index + 1}`,
  role: "Member",
  claimedName: false,
}));
const none: CommunityListMore = { state: "none", manual: false, sentinelRef: null, onLoadMore: () => {} };

createRoot(document.getElementById("root")!).render(
  <CommunitySections
    members={<CommunityMembersList total={30} status="ready" members={members} onRetry={() => {}} more={none} />}
    events={<CommunityEventsList status="ready" cards={[]} onRetry={() => {}} more={none} />}
  />,
);
