// The tokens the Sites root loads.
import "@dcl/one-ui/foundations/colors/colors.css";
import "@dcl/one-ui/foundations/spacing/spacing.css";
import "@dcl/one-ui/foundations/layout/layout.css";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { PreviewSurface } from "@dcl/one-ui/apps/shop/preview";

// The item page's preview while its 3D preview loads under the item's thumbnail: the spinner and its text over the
// Shop's blue, where the hidden preview would draw.
const THUMB = "data:image/svg+xml," + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10" fill="#888"/></svg>');

function Preview() {
  const canvas = location.hash === "#canvas";
  const [ready, setReady] = useState(false);
  return (
    <div style={{ position: "relative", width: 860, height: 620, background: "rgb(76, 118, 201)" }}>
      {/* Give both stages PreviewFrame's default fade so a missing overlay reset is visible. */}
      <style>{".preview-stage { transition: opacity 200ms ease-out; }"}</style>
      <PreviewSurface
        status={ready ? "ready" : "loading"}
        renderer={ready && !canvas ? "bevy" : undefined}
        name="Darkmatter"
        thumbnail={ready && canvas ? undefined : THUMB}
        overlay
        loading={false}
        unavailable={false}
      >
        {canvas ? <canvas className="preview-stage" /> : <iframe className="preview-stage" title="3D preview" />}
      </PreviewSurface>
      <button onClick={() => setReady(!ready)}>Toggle scene</button>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<Preview />);
