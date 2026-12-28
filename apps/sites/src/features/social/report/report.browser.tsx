import "@dcl/one-ui/foundations/colors/colors.css";
import "@dcl/one-ui/foundations/spacing/spacing.css";
import "@dcl/one-ui/foundations/layout/layout.css";
import "@dcl/one-ui/apps/sites/inter.css";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRoot } from "react-dom/client";
import { Link, MemoryRouter, Route, Routes } from "react-router";
import ReportForm from "./ReportForm";
import ReportSuccess from "./ReportSuccess";

document.body.style.margin = "0";

createRoot(document.getElementById("root")!).render(
  <QueryClientProvider client={new QueryClient()}>
    <MemoryRouter initialEntries={["/report"]}>
      <Link id="confirmation" to="/report/success" state={{ submitted: true }}>
        View confirmation
      </Link>
      <Routes>
        <Route path="/report" element={<ReportForm trackCtx={{ sid: "report-test" }} />} />
        <Route path="/report/success" element={<ReportSuccess />} />
      </Routes>
    </MemoryRouter>
  </QueryClientProvider>,
);
