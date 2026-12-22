// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import StorageRoute from "./storage.$";

const session = vi.hoisted(() => {
  Object.assign(window, {
    __vite_plugin_react_preamble_installed__: true,
    $RefreshSig$: () => (type: unknown) => type,
    $RefreshReg$: () => {},
  });
  return { identity: { signer: "0x" + "a".repeat(40) } };
});
vi.mock("@/data/lib/auth/context", () => ({ useAuth: () => session }));
vi.mock("@/features/components/chrome/SitesLayout", () => ({ default: ({ children }: { children: ReactNode }) => children }));
vi.mock("@/data/lib/auth/signer", () => ({
  signedFetch: async (id: { signer: string }, url: string) => Response.json(url.includes("/usage/")
    ? { usedBytes: 1, maxTotalSizeBytes: 50 }
    : { data: [id.signer.endsWith("a") ? "FIRST" : "SECOND"], pagination: { total: 1 } }),
}));

afterEach(cleanup);

it("drops the secret draft and selection when switching wallets at the same URL", async () => {
  const client = new QueryClient();
  const router = createMemoryRouter([{ path: "/storage/*", Component: StorageRoute }], {
    initialEntries: ["/storage/env?position=0,0"],
  });
  render(<QueryClientProvider client={client}><RouterProvider router={router} /></QueryClientProvider>);
  fireEvent.click(await screen.findByLabelText("Select FIRST"));
  fireEvent.click(screen.getByText("Replace"));
  fireEvent.change(screen.getByLabelText("New secret"), { target: { value: "unsaved" } });
  session.identity = { signer: "0x" + "b".repeat(40) };
  await act(async () => { await router.navigate("/storage/env?position=0,0"); });
  expect(screen.queryByLabelText("New secret")).toBeNull();
  expect(screen.queryByLabelText("Select FIRST")).toBeNull();
  expect(await screen.findByLabelText("Select SECOND")).toBeTruthy();
  expect(screen.queryByText(/Delete selected/)).toBeNull();
});
