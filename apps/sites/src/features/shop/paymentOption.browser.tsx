// The design system's PaymentOption in both of its modes, a radio row and a checkbox row (`multiple`), side by side
// as a purchase dialog draws them: for paymentOption.browser.test.ts, which measures their check boxes.
import "@dcl/one-ui/foundations/colors/colors.css";
import "@dcl/one-ui/foundations/spacing/spacing.css";
import "@dcl/one-ui/foundations/layout/layout.css";
import "@dcl/one-ui/foundations/typography/inter.css";
import { createRoot } from "react-dom/client";
import { PaymentOption } from "@dcl/one-ui";

document.body.style.margin = "0";

createRoot(document.getElementById("root")!).render(
  <div style={{ display: "grid", gap: 8, padding: 16 }}>
    <PaymentOption
      name="pay"
      value="credits"
      checked
      onSelect={() => {}}
      currency="credits"
      label="Credits"
      balanceLabel="Credits Balance:"
      balance="200"
      price="50"
      testId="radio"
    />
    <PaymentOption
      multiple
      checked
      onCheckedChange={() => {}}
      currency="mana"
      network="polygon"
      label="Polygon MANA"
      balanceLabel="MANA Balance:"
      balance="3,400"
      price="500"
      testId="checkbox"
    />
  </div>,
);
