import "@dcl/one-ui/foundations/colors/colors.css";
import "@dcl/one-ui/foundations/spacing/spacing.css";
import { createRoot } from "react-dom/client";
import { Rail } from "@dcl/one-ui";

document.body.style.margin = "0";
document.body.style.background = "#fff";

// Four full-width cards with white covers: the arrow has to stay on top of the lightest artwork.
const cards = Array.from({ length: 4 }, (_, index) => (
  <div
    key={index}
    data-card={index}
    style={{ flex: "0 0 100%", height: 240, scrollSnapAlign: "start", background: "#fff", border: "1px solid #ccc", boxSizing: "border-box" }}
  >
    <button type="button" style={{ width: "100%", height: "100%", background: "transparent", border: 0 }} data-testid={`card-${index}`}>
      Card {index + 1}
    </button>
  </div>
));

createRoot(document.getElementById("root")!).render(
  <main style={{ padding: 16 }}>
    <Rail label="live scenes" count={cards.length}>
      {cards}
    </Rail>
  </main>,
);
