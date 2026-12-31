// @vitest-environment jsdom
import "../../test-setup";
import { seenForForm, seenNow } from "@dcl/one-ui/apps/shop/checkout/chain/attempts";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";

import { chromeNotificationsQuery } from "@/data/lib/chrome";
import { listingCancelled, markListingCancelled } from "./dead-listings";
import { ShopDataAgain } from "./ShopDataAgain";

let read: () => Promise<string>;
function Page() {
  const { data } = useQuery({ queryKey: ["token"], queryFn: () => read(), retry: false });
  return <p>{data}</p>;
}
let readSite: () => Promise<string[]>;
function TopBar() {
  const { data } = useQuery({ ...chromeNotificationsQuery("0xa"), queryFn: () => readSite() as never, retry: false });
  return <p>{data ? "bell" : null}</p>;
}
function show(bar?: ReactNode) {
  const qc = new QueryClient();
  render(
    <QueryClientProvider client={qc}>
      <ShopDataAgain />
      <Page />
      {bar}
    </QueryClientProvider>,
  );
  return qc;
}
/** Another tab's request, which this page hears of only once `told`. */
const request = () => act(async () => localStorage.setItem("dcl-shop-attempt-revision:v1:abc", `r${Math.random()}`));
const told = () => act(async () => void window.dispatchEvent(new StorageEvent("storage", { key: "dcl-shop-attempt-revision:v1:abc" })));
const otherTab = async () => {
  await request();
  await told();
};
afterEach(() => vi.restoreAllMocks());

it("reads the data again when another tab made a request, and no form goes on until it has", async () => {
  read = async () => "before";
  const qc = show();
  await screen.findByText("before");
  qc.setQueryData(["left"], "old");
  let answer = (_: string) => {};
  read = () => new Promise((done) => (answer = done));
  await otherTab();
  expect(seenForForm(null).old).toBe(true);
  // What no page shows is gone, so nothing opened later starts from it.
  expect(qc.getQueryData(["left"])).toBeUndefined();
  await act(async () => answer("after"));
  await screen.findByText("after");
  expect(seenForForm(null).old).toBe(false);
});

it("holds back a form that opens on data from before the other tab's request, before the page hears of it", async () => {
  let answer = (_: string) => {};
  read = () => new Promise((done) => (answer = done));
  show();
  await request();
  await act(async () => answer("before"));
  await screen.findByText("before");
  read = async () => "after";
  let form = seenNow();
  await act(async () => void (form = seenForForm(null)));
  expect(form.of("abc")).toBeUndefined();
  await screen.findByText("after");
  expect(seenForForm(form).of("abc")).toMatch(/^r/);
});

it("stays old while the read fails, and asks for it again", async () => {
  read = async () => "before";
  show();
  await screen.findByText("before");
  const failing = vi.fn(() => Promise.reject(new Error("down")));
  read = failing;
  await otherTab();
  await waitFor(() => expect(failing).toHaveBeenCalledTimes(1));
  await act(async () => void expect(seenForForm(null).old).toBe(true));
  await waitFor(() => expect(failing).toHaveBeenCalledTimes(2));
  read = async () => "after";
  await act(async () => void seenForForm(null));
  await screen.findByText("after");
  expect(seenForForm(null).old).toBe(false);
});

it("keeps what this page saw cancelled, which no page reads", async () => {
  read = async () => "before";
  const qc = show();
  await screen.findByText("before");
  markListingCancelled(qc, "trade-1");
  read = async () => "after";
  await otherTab();
  await screen.findByText("after");
  expect(listingCancelled(qc, "trade-1")).toBe(true);
});

it("goes on once the Shop's data is read, whatever the site's top bar can't read", async () => {
  read = async () => "before";
  readSite = async () => [];
  show(<TopBar />);
  await screen.findByText("before");
  await screen.findByText("bell");
  read = async () => "after";
  readSite = () => Promise.reject(new Error("down"));
  await otherTab();
  await screen.findByText("after");
  expect(seenForForm(null).old).toBe(false);
});
