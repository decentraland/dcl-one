# Website previews

A pull request that changes the website or the services gets a link to its own copy of the website, connected to dcl.dev ([decision](adr/2026-12-12-website-previews-on-dcl-dev.md)). The link is in a comment the workflow keeps up to date on the pull request, and in its **View deployment** button.

Sign in only with a throwaway wallet. The preview runs the pull request's code, and dcl.dev's data and payments are real.

Only the website is the pull request's: the services and the Explorer are dcl.dev's. Every upload of a pull request answers at one address, a new upload removes the earlier ones, and closing the pull request removes the rest (`sites-preview-cleanup.yml`).

The workflow runs on `pull_request`, so anyone who can push a branch can change it and read `CLOUDFLARE_API_TOKEN`. Give the token the Cloudflare Pages edit permission alone, in an account that holds nothing but the preview project.

## Enable it

1. In a Cloudflare account on the Workers Paid plan, create a Pages project by direct upload, named `dcl-one-sites-preview`, with production branch `main`. The free plan stops a page's server after 10 ms of processor time, which the website's pages exceed.
2. Set the repository secret `CLOUDFLARE_API_TOKEN`, and `CLOUDFLARE_ACCOUNT_ID` as a variable or a secret.
3. Set the repository variable `SITES_PREVIEW_ENABLED` to `true`.

`SITES_PREVIEW_PAGES_PROJECT` names another project, and `SITES_PREVIEW_BACKEND` another node than `https://dcl.dev`.

## What a change to the website can break

The preview's server runs on Cloudflare with no disk, no `node_modules` and no code built from text at run time. The website's own code is unchanged for it: the build adjusts the copy it bundles. A change to the website that breaks one of these stops the pull request's preview, not the website.

| Change | What happens | Fix |
| --- | --- | --- |
| The server build imports `node:fs` in another form, or more than once (`apps/sites/src/data/lib/docs/content.server.ts` is the one reader today) | The preview build stops: "The Sites server no longer imports node:fs once" | Update the swap in `scripts/preview/vite.config.mts` and `scripts/preview/docs-fs.mts` |
| The docs reader calls a disk function other than `statSync`, `readFileSync` and `createReadStream` | Docs pages fail in the runtime check | Add the function to `scripts/preview/docs-fs.mts` |
| Server code reads another file from disk | That page fails in a preview; the runtime check sees it only on the pages it opens | Carry the file in `scripts/preview/data.mts` and serve it from memory, or send its path to the node in `scripts/node-routes.ts` |
| A server dependency needs a native module, builds code from text when the page loads, or uses a Node module Cloudflare lacks | The runtime check fails with Cloudflare's error | Leave it out of the worker in `scripts/preview/vite.config.mts`, as `pg-native` is, or replace it |
| A new path the node answers | The preview answers it with the website's "not found" | Add it to `scripts/node-routes.ts` |
| A client file over 25 MiB, over 20,000 client files, or a server bundle over 64 MiB | `scripts/preview/assemble.mts` stops with the limit it met | Shrink it, or serve it from the node |

The runtime check (`scripts/preview/smoke.mts`) opens the home page, a docs page, the docs manifest, one client script and `/about`. A page that depends on something new gets a line there.

## Build one locally

```sh
cd apps/sites
pnpm run build
pnpm exec vite build --config scripts/preview/vite.config.mts
node scripts/preview/assemble.mts build/preview-output
```

`build/preview-output` holds `wrangler.toml` and `dist`, the folder `wrangler pages dev` serves and `wrangler pages deploy` uploads when run there. `node scripts/preview/smoke.mts <address>` checks a running preview.
