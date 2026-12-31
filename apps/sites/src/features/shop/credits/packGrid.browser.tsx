// The Credits page's packs, loading until `window.arrive()` and again after `window.reload()`, for PackGrid.browser.test.ts, which measures both states.
import "@dcl/one-ui/foundations/colors/colors.css";
import "@dcl/one-ui/foundations/spacing/spacing.css";
import "@dcl/one-ui/foundations/layout/layout.css";
import "@dcl/one-ui/foundations/typography/inter.css";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { CREDIT_PACKS } from "@shop/credits/packs";
import { PackGrid } from "./CreditsPage";

document.body.style.margin = "0";
document.body.style.background = "#1b0a33";

function Page() {
  const [loading, setLoading] = useState(!location.hash.includes("ready"));
  Object.assign(window, { arrive: () => setLoading(false), reload: () => setLoading(true) });
  return (
    <main className="shop-credits">
      <section className="shop-credits__hero">
        <PackGrid packs={loading ? [] : CREDIT_PACKS} loading={loading} onSelect={() => {}} />
      </section>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<Page />);
