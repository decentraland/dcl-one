// @vitest-environment jsdom
import { act, fireEvent, render } from "@testing-library/react";
import { hydrateRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { webScrollbarClassName } from "@dcl/one-ui";
import { createRoutesStub, Link, Outlet } from "react-router";
import { configuredCreditsManager, shopChainEnvironment } from "@web-core/shop-chain-env";
import { describe, expect, it, vi } from "vitest";

import { Layout, RouteHeadScripts } from "./root";
import { handle as downloadSuccessHandle } from "./routes/download_success";
import { handle as profileHandle } from "./routes/profile_.$address.($tab)";

vi.hoisted(() => {
  Object.assign(window, { __vite_plugin_react_preamble_installed__: true });
});

// The literal text, not the exported constant: a change to the script that runs before hydration must fail here.
const EMBED_BOOT = '(function(){try{if(self!==top)document.documentElement.setAttribute("data-embed","1")}catch(e){}})()';

describe("root document head", () => {
  it.each([
    ["/profile/me", true],
    ["/profile/me/places", true],
    ["/profile/0xabc/photos", true],
    ["/events/new-event", true],
    ["/events/edit-event/123", true],
    ["/events", false],
    ["/events/new-eventual", false],
    ["/profiles", false],
    ["/account", false],
  ] as const)(
    "sets the shared document scrollbar for the profile and event editor at %s",
    (path, expected) => {
      const Stub = createRoutesStub([{ id: "root", path: "*", Component: () => <Layout>{null}</Layout> }]);
      const html = renderToString(<Stub initialEntries={[path]} />);
      const element = new DOMParser().parseFromString(html, "text/html").documentElement;
      expect(element.classList.contains(webScrollbarClassName)).toBe(expected);
    },
  );

  it("runs the embed boot script inline in <head>, before the page renders", () => {
    const Stub = createRoutesStub([{ id: "root", path: "/", Component: () => <Layout>{null}</Layout> }]);
    const html = renderToString(<Stub initialEntries={["/"]} />);
    const head = html.slice(html.indexOf("<head>"), html.indexOf("</head>"));
    expect(head).toContain(`<script>${EMBED_BOOT}</script>`);
  });

  it.each(["en", "es", "fr", "zh", "ko", "ja"])("sets the profile document language to %s", (locale) => {
    const Stub = createRoutesStub([{
      id: "root",
      path: "/",
      Component: () => <Layout>{null}</Layout>,
      children: [{ path: "profile/:address/:tab?", handle: profileHandle }],
    }]);
    const html = renderToString(
      <Stub initialEntries={["/profile/0xabc/places"]} hydrationData={{ loaderData: { root: { locale } } }} />,
    );
    expect(new DOMParser().parseFromString(html, "text/html").documentElement.lang).toBe(locale);
  });

  it("uses the download confirmation's requested language in the server-rendered document", () => {
    const Stub = createRoutesStub([{
      id: "root",
      path: "/",
      Component: () => <Layout>{null}</Layout>,
      children: [{ id: "routes/download_success", path: "download_success", handle: downloadSuccessHandle }],
    }]);
    const html = renderToString(
      <Stub
        initialEntries={["/download_success?lang=es"]}
        hydrationData={{ loaderData: { root: { locale: "fr" }, "routes/download_success": { locale: "es" } } }}
      />,
    );
    expect(html).toContain('<html lang="es"');
  });

  describe("when the root loader read the node's network", () => {
    it("should publish its network id before any module reads the page's environment", () => {
      const Stub = createRoutesStub([{ id: "root", path: "/", Component: () => <Layout>{null}</Layout> }]);
      const html = renderToString(
        <Stub initialEntries={["/"]} hydrationData={{ loaderData: { root: { nodeNetworkId: 11155111 } } }} />,
      );
      const head = html.slice(html.indexOf("<head>"), html.indexOf("</head>"));
      expect(head).toMatch(/window\.__DCL_PUBLIC__=\{[^<]*(&quot;|")nodeNetworkId(&quot;|"):11155111[,}]/);
    });
  });

  it("runs a route's head script inline in <head> of the document the server sends", () => {
    const Stub = createRoutesStub([{ id: "root", path: "/", Component: () => <Layout>{null}</Layout>, handle: { headScript: "/*cart*/" } }]);
    const html = renderToString(<Stub initialEntries={["/"]} />);
    const head = html.slice(html.indexOf("<head>"), html.indexOf("</head>"));
    expect(head).toContain("<script>/*cart*/</script>");
  });

  it("hydrates the empty text of the browser bundle over the server's script, without a mismatch", async () => {
    const page = (headScript: string) =>
      createRoutesStub([{ id: "root", path: "/", Component: () => <div><RouteHeadScripts /><p>after</p></div>, handle: { headScript } }]);
    const Server = page("/*cart*/");
    const Browser = page("");
    const container = document.createElement("div");
    container.innerHTML = renderToString(<Server initialEntries={["/"]} />);
    const onRecoverableError = vi.fn();
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    await act(async () => void hydrateRoot(container, <Browser initialEntries={["/"]} />, { onRecoverableError }));
    expect(onRecoverableError).not.toHaveBeenCalled();
    expect(consoleError).not.toHaveBeenCalled();
    expect(container.querySelector("script")?.textContent).toBe("/*cart*/");
    consoleError.mockRestore();
  });
});

it("publishes the deployment settlement in the play document", () => {
  const Stub = createRoutesStub([{ id: "root", path: "*", Component: () => <Layout>{null}</Layout> }]);
  const root = { shopChainId: "80002", shopCreditsManager: `0x${"a1".repeat(20)}` };
  const html = renderToString(<Stub initialEntries={["/play/"]} hydrationData={{ loaderData: { root } }} />);
  const head = html.slice(html.indexOf("<head>"), html.indexOf("</head>")).replaceAll("&quot;", '"');
  const config = head.match(/window\.__DCL_PUBLIC__=(\{[^<]*?\})/)?.[1];
  expect(JSON.parse(config ?? "{}")).toMatchObject(root);
});

it("keeps the deployed chain when navigating from an unmatched document to Shop", async () => {
  const manager = `0x${"a1".repeat(20)}`;
  vi.stubEnv("VITE_SHOP_CHAIN_ID", "137");
  vi.stubEnv("SHOP_CHAIN_ID", "80002");
  vi.stubEnv("SHOP_CREDITS_MANAGER", manager);
  const loader = vi.fn(() => ({ shopChainId: "80002", shopCreditsManager: manager }));
  const Stub = createRoutesStub([{
    id: "root", path: "/", loader, Component: Outlet,
    ErrorBoundary: ({ error }) => {
      expect(error).toMatchObject({ status: 404 });
      const link = <Link to="/shop">Shop</Link>;
      return typeof window === "undefined" ? <Layout>{link}</Layout> : link;
    },
    children: [{ path: "shop", Component: () => <p>Chain {shopChainEnvironment().settlementChainId}</p> }],
  }]);
  const page = <Stub initialEntries={["/missing/page"]} />;
  try {
    vi.stubGlobal("window", undefined);
    const html = renderToString(page);
    expect(loader).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
    const config = html.replaceAll("&quot;", '"').match(/window\.__DCL_PUBLIC__=(\{[^<]*?\})/)?.[1];
    window.__DCL_PUBLIC__ = JSON.parse(config ?? "{}");
    const client = render(page);
    fireEvent.click(client.getByRole("link", { name: "Shop" }));
    expect(await client.findByText("Chain 80002")).toBeTruthy();
    expect(loader).toHaveBeenCalledOnce();
    expect(configuredCreditsManager(80002)).toBe(manager);
    client.unmount();
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    delete window.__DCL_PUBLIC__;
  }
});
