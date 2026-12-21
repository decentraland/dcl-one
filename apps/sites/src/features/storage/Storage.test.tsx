// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, fireEvent, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { signedFetch } from "@/data/lib/auth/signer";
import type { AuthIdentity } from "@/data/lib/auth/types";
import { Storage } from "./Storage";

vi.hoisted(() => {
  Object.assign(window, {
    __vite_plugin_react_preamble_installed__: true,
    $RefreshSig$: () => (type: unknown) => type,
    $RefreshReg$: () => {},
  });
});
vi.mock("@/data/lib/auth/signer", async original => ({ ...await original<typeof import("@/data/lib/auth/signer")>(), signedFetch: vi.fn() }));
const id = { signer: "0x" + "b".repeat(40) } as AuthIdentity;
const send = vi.mocked(signedFetch);
function open(path: string, identity: AuthIdentity | null = id) {
  render(<MemoryRouter initialEntries={[path]}><QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <Storage identity={identity} />
  </QueryClientProvider></MemoryRouter>);
}
afterEach(() => { cleanup(); vi.restoreAllMocks(); send.mockReset(); });

it("preserves the Creator Hub location through login", () => {
  const url = "/storage/env?position=1%2C2";
  open(url, null);
  expect(screen.getByRole("link", { name: /Sign in/ }).getAttribute("href")).toContain(encodeURIComponent(url));
  expect(send).not.toHaveBeenCalled();
});

it("refuses to treat an invalid realm as LAND", () => {
  open("/storage/env?realm=misspelled&position=0,0");
  expect(screen.getByRole("alert").textContent).toContain("Invalid scene");
  expect(send).not.toHaveBeenCalled();
});

it("requires confirmation and keeps only failed keys selected", async () => {
  send.mockImplementation(async (_, path, options) => {
    if (options?.method === "DELETE") return new Response(null, { status: path.endsWith("/score") ? 403 : 204 });
    return Response.json(path.includes("/usage/") ? { usedBytes: 1, maxTotalSizeBytes: 5 } :
      { data: [{ key: "score", value: 10 }, { key: "active", value: true }], pagination: { total: 2 } });
  });
  open("/storage/scene?position=-3,2");
  fireEvent.click(await screen.findByLabelText("Select score"));
  fireEvent.click(screen.getByLabelText("Select active"));
  fireEvent.click(screen.getByText("Delete selected (2)"));
  expect(screen.getByText(/Delete 2 selected keys/).textContent).toContain("Genesis City · -3,2");
  fireEvent.click(screen.getByText("Cancel"));
  expect(send.mock.calls.some(c => c[2]?.method === "DELETE")).toBe(false);
  fireEvent.click(screen.getByText("Delete selected (2)"));
  fireEvent.click(screen.getByText("Confirm delete"));
  await screen.findByText(/Could not delete: score/);
  expect(screen.getByText("Delete selected (1)")).toBeTruthy();
});

it("writes a secret only after confirmation and removes it from the form", async () => {
  send.mockImplementation(async (_, path, init) => init?.method === "PUT" ? new Response(null, { status: 204 }) :
    Response.json(path.includes("/usage/") ? { usedBytes: 1, maxTotalSizeBytes: 5 } : { data: ["TOKEN"], pagination: { total: 1 } }));
  open("/storage/env?realm=foo.eth&position=1,1");
  fireEvent.click(await screen.findByText("Replace"));
  const field = screen.getByLabelText("New secret") as HTMLInputElement;
  expect(field.type).toBe("password");
  fireEvent.change(field, { target: { value: "dummy" } });
  fireEvent.click(screen.getByText("Save"));
  fireEvent.click(screen.getByText("Confirm save"));
  await waitFor(() => expect(screen.queryByLabelText("New secret")).toBeNull());
  expect(send.mock.calls.find(c => c[2]?.method === "PUT")?.[2]?.body).toBe('{"value":"dummy"}');
});

it.each(["json", "csv"])("downloads a signed %s export for the selected scene", async format => {
  const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  const create = vi.fn(() => "blob:unit-test");
  vi.stubGlobal("URL", class extends URL {
    static createObjectURL = create;
    static revokeObjectURL = vi.fn();
  });
  try {
    send.mockImplementation(async (_, path) => {
      if (path.includes("/exports")) return new Response("sample");
      return Response.json(path.includes("/usage/") ? { usedBytes: 0, maxTotalSizeBytes: 5 } :
        { data: [], pagination: { total: 0 } });
    });
    open("/storage/scene?realm=test.eth&position=-2,3");
    fireEvent.click(await screen.findByText(format.toUpperCase()));
    await waitFor(() => expect(click).toHaveBeenCalledOnce());
    const download = send.mock.calls.find(call => call[1].endsWith("/exports?format=" + format));
    expect(download?.[2]).toMatchObject({ method: "POST", metadata: { realmName: "test.eth", parcel: "-2,3" } });
    expect(create).toHaveBeenCalledOnce();
  } finally { vi.unstubAllGlobals(); }
});

it("moves back after deleting the last key on the last page", async () => {
  let total = 21;
  send.mockImplementation(async (_, url, init) => {
    if (init?.method === "DELETE") {
      total--;
      return new Response(null, { status: 204 });
    }
    if (url.includes("/usage/")) return Response.json({ usedBytes: 5, maxTotalSizeBytes: 10 });
    const last = url.includes("offset=20");
    const data = last ? (total === 21 ? [{ key: "last", value: 1 }] : []) : [{ key: "first", value: 1 }];
    return Response.json({ data, pagination: { total } });
  });
  open("/storage/scene?position=0,0");
  fireEvent.click(await screen.findByRole("button", { name: "Next page" }));
  fireEvent.click(await screen.findByLabelText("Select last"));
  fireEvent.click(screen.getByText("Delete selected (1)"));
  fireEvent.click(screen.getByText("Confirm delete"));
  expect(await screen.findByLabelText("Select first")).toBeTruthy();
  await waitFor(() => expect(screen.queryByRole("button", { name: "Next page" })).toBeNull());
});

it("pages the deduplicated LAND snapshot without fetching it again", async () => {
  const fetcher = vi.fn(async (url: string) => Response.json(url.includes("/lands-access") ? {
    ownerParcels: Array.from({ length: 21 }, (_, i) => ({ x: String(i), y: "1" })),
    updateOperatorParcels: [], approvedParcels: [], grantorParcels: [],
    ownerEstates: [], updateOperatorEstates: [], approvedEstates: [], grantorEstates: [],
  } : { worlds: [], total: 0 }));
  vi.stubGlobal("fetch", fetcher);
  try {
    open("/storage/select");
    fireEvent.click(screen.getByRole("tab", { name: "LAND" }));
    fireEvent.click(await screen.findByRole("button", { name: "Next page" }));
    expect(await screen.findByText(/Genesis City · 20,1/)).toBeTruthy();
    expect(fetcher.mock.calls.filter(([url]) => url.includes("/lands-access"))).toHaveLength(1);
  } finally {
    vi.unstubAllGlobals();
  }
});
