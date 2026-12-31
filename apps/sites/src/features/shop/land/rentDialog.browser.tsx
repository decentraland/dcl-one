import "@dcl/one-ui/foundations/colors/colors.css";
import "@dcl/one-ui/foundations/spacing/spacing.css";
import "@dcl/one-ui/foundations/layout/layout.css";
import "@dcl/one-ui/apps/sites/inter.css";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { ShopRentDialog, type ShopRentStep } from "@dcl/one-ui";

// The rent dialog between Review and Confirm, with the total kept as the rent page keeps it. How many times Confirm was
// pressed is written on <html>.
const details = { period: "30 days · until Jan 29", total: "30", operator: "You" };

function Fixture() {
  const [at, setAt] = useState<"review" | "confirm">("review");
  const [typed, setTyped] = useState("");
  const [confirms, setConfirms] = useState(0);
  document.documentElement.dataset.confirms = String(confirms);
  const step: ShopRentStep =
    at === "review"
      ? { kind: "review", details, canContinue: true, onContinue: () => setAt("confirm"), onBack: () => {} }
      : { kind: "confirm", details, typed, onTyped: setTyped, canContinue: typed === "30", onContinue: () => setConfirms((n) => n + 1), onBack: () => setAt("review") };
  return <ShopRentDialog item={{ name: "Parcel 12,-4", kind: "LAND" }} step={step} onClose={() => {}} />;
}

createRoot(document.getElementById("root")!).render(<Fixture />);
