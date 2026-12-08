import { createRequestHandler, type ServerBuild } from "react-router";

export type TestRoute = {
  id: string;
  parentId?: string;
  path?: string;
  module: object;
  loader?: boolean;
  clientLoader?: boolean;
};

export function testRequestHandler(entry: object, routes: TestRoute[]) {
  const build = {
    entry: { module: entry },
    routes: Object.fromEntries(routes.map(({ id, parentId, path, module }) => [id, { id, parentId, path, index: undefined, caseSensitive: undefined, module }])),
    assets: {
      entry: { module: "/entry.js", imports: [] },
      url: "/manifest.js",
      version: "test",
      routes: Object.fromEntries(routes.map(({ id, parentId, path, loader = true, clientLoader = false }) => [id, {
        id, parentId, path, module: `/${id}.js`, imports: [], css: [], hasAction: false, hasLoader: loader, hasClientAction: false,
        hasClientLoader: clientLoader, hasClientMiddleware: false, hasErrorBoundary: id === "root",
      }])),
    },
    publicPath: "/",
    assetsBuildDirectory: "build/client",
    basename: "/",
    future: {},
    ssr: true,
    isSpaMode: false,
    prerender: [],
    routeDiscovery: { mode: "initial" },
  } as unknown as ServerBuild;
  return createRequestHandler(build, "production");
}
