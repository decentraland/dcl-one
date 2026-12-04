import "@dcl/one-ui/foundations/colors/colors.css";
import { createRoot } from "react-dom/client";
import SiteLayout from "@dcl/one-ui/components/AppChrome/SiteLayout";
import SectionSubnav from "@dcl/one-ui/components/AppChrome/SectionSubnav";
import layout from "./SitesLayout.module.css";
import topBar from "./SitesTopBar.module.css";

document.body.style.margin = "0";
const root = createRoot(document.getElementById("root")!);

Object.assign(window, {
  renderPage(section: boolean) {
    root.render(
      <SiteLayout className={layout.root} navigation={<header className={topBar.root} />}>
        {section ? <SectionSubnav /> : null}
        <div style={{ height: 3000 }} />
      </SiteLayout>,
    );
  },
});
