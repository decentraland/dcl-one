import "@dcl/one-ui/foundations/colors/colors.css";
import "@dcl/one-ui/foundations/spacing/spacing.css";
import "@dcl/one-ui/foundations/layout/layout.css";
import "@dcl/one-ui/apps/sites/inter.css";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router";
import CreateLanding from "./CreateLanding";

document.body.style.margin = "0";
document.body.style.fontFamily = "Inter, system-ui, sans-serif";

const client = new QueryClient();
client.setQueryData(["places", "hot-scenes"], [
  { id: "scene", name: "Live scene", baseCoords: [1, 95], usersTotalCount: 2, parcels: [[1, 95]], thumbnail: "" },
]);
client.setQueryData(["blog", "latest"], [
  {
    id: "post",
    title: "Community news",
    url: "/blog/announcements/news",
    publishedDate: "2026-10-05",
    image: null,
    category: { slug: "announcements", title: "Announcements", url: "/blog/announcements" },
  },
]);

createRoot(document.getElementById("root")!).render(
  <QueryClientProvider client={client}>
    <MemoryRouter>
      <CreateLanding />
    </MemoryRouter>
  </QueryClientProvider>
);
