// @vitest-environment jsdom
import "../../test-setup";
import { seenForForm } from "@dcl/one-ui/apps/shop/checkout/chain/attempts";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import { ShopDataAgain } from "./ShopDataAgain";

let read: () => Promise<string>;
function Page() {
  const { data } = useQuery({ queryKey: ["token"], queryFn: () => read(), retry: false });
  return <p>{data}</p>;
}
function show() {
  const qc = new QueryClient();
  render(
    <QueryClientProvider client={qc}>
      <ShopDataAgain />
      <Page />
    </QueryClientProvider>,
  );
  return qc;
}
const otherTab = () => act(async () => void window.dispatchEvent(new StorageEvent("storage", { key: "dcl-shop-attempt-revision:v1:abc" })));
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
