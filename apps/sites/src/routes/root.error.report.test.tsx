// @vitest-environment jsdom
import { cleanup, render, waitFor } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { addPageErrorSink } from "@explorer-core/lib/pageErrors";

import { ErrorBoundary } from "./root";

vi.hoisted(() => {
  Object.assign(window, {
    __vite_plugin_react_preamble_installed__: true,
    $RefreshSig$: () => (type: unknown) => type,
    $RefreshReg$: () => {},
  });
});

// What the root boundary reports: an error that is a failure, never a route's own response.
const reports = vi.fn();
let remove: () => void;

beforeEach(() => {
  remove = addPageErrorSink(window as never, { report: reports });
  // the boundary also tells the node's log about an error, which this test does not read
  vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 204 })));
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  cleanup();
  remove();
  reports.mockReset();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const renderBoundary = (error: unknown) => {
  const router = createMemoryRouter([{ id: "root", path: "/", Component: () => null, ErrorBoundary: ErrorBoundary as never }], { hydrationData: { errors: { root: error } } });
  render(<RouterProvider router={router} />);
};

describe("the root error boundary's report", () => {
  it("reports an error it shows the error page for", async () => {
    const failure = new Error("a bug in a page");
    renderBoundary(failure);
    await waitFor(() => expect(reports).toHaveBeenCalledTimes(1));
    expect(reports.mock.calls[0]![0]).toMatchObject({ kind: "caught", error: failure });
  });

  it.each([404, 403, 410, 503])("reports no response a route answered with, as %s", (status) => {
    renderBoundary({ status, statusText: "", internal: false, data: "" });
    expect(reports).not.toHaveBeenCalled();
  });
});
