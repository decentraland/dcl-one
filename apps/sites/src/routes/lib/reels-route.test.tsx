// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { addPageErrorSink } from "@explorer-core/lib/pageErrors";

import { ReelErrorBoundary } from "./reels-route";

vi.hoisted(() => {
  Object.assign(window, {
    __vite_plugin_react_preamble_installed__: true,
    $RefreshSig$: () => (type: unknown) => type,
    $RefreshReg$: () => {},
  });
});

afterEach(cleanup);

describe("when a gallery address is invalid", () => {
  it("should show gallery-specific copy without a retry", async () => {
    const router = createMemoryRouter([
      {
        path: "/",
        loader() {
          throw new Response(null, { status: 404 });
        },
        errorElement: <ReelErrorBoundary missing="invalid-gallery" />,
        Component: () => null,
        HydrateFallback: () => null,
      },
    ]);
    render(<RouterProvider router={router} />);
    expect(await screen.findByText("Gallery not found")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });
});

describe("when Catalyst is temporarily unavailable", () => {
  it("should revalidate the route after the user retries", async () => {
    const loader = vi
      .fn()
      .mockRejectedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(null);
    const router = createMemoryRouter([
      {
        path: "/",
        loader,
        errorElement: <ReelErrorBoundary />,
        Component: () => <p>Recovered photo</p>,
        HydrateFallback: () => null,
      },
    ]);
    render(<RouterProvider router={router} />);
    await userEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Recovered photo")).toBeTruthy();
    expect(loader).toHaveBeenCalledTimes(2);
  });
});

describe("when the gallery's route fails", () => {
  const renderFailing = (loader: () => never) => {
    const router = createMemoryRouter([{ path: "/", loader, errorElement: <ReelErrorBoundary />, Component: () => null, HydrateFallback: () => null }]);
    render(<RouterProvider router={router} />);
  };

  it("should report an error the route threw, and no response it answered with", async () => {
    const report = vi.fn();
    const remove = addPageErrorSink(window as never, { report });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const failure = new Error("the loader has a bug");
    renderFailing(() => {
      throw failure;
    });
    expect(await screen.findByRole("button", { name: "Try again" })).toBeTruthy();
    expect(report).toHaveBeenCalledTimes(1);
    expect(report.mock.calls[0]![0]).toMatchObject({ kind: "caught", error: failure });
    cleanup();
    report.mockClear();
    renderFailing(() => {
      throw new Response(null, { status: 503 });
    });
    expect(await screen.findByRole("button", { name: "Try again" })).toBeTruthy();
    renderFailing(() => {
      throw new Response(null, { status: 404 });
    });
    expect(report).not.toHaveBeenCalled();
    remove();
  });
});
