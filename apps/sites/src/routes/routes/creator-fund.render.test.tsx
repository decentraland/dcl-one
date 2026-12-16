// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createRoutesStub } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CREATOR_FUND_FAQ } from "@/features/creator-fund/faq";
import CreatorFundPage, { meta } from "./creator-fund";

vi.hoisted(() =>
  Object.assign(window, {
    __vite_plugin_react_preamble_installed__: true,
    $RefreshReg$: () => {},
    $RefreshSig$: () => (type: unknown) => type,
  }),
);

function openPage(search = "") {
  const Stub = createRoutesStub([
    { path: "/creator-fund", Component: CreatorFundPage },
  ]);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <Stub initialEntries={[`/creator-fund${search}`]} />
    </QueryClientProvider>,
  );
  return within(screen.getByRole("main"));
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("/creator-fund", () => {
  it("shows the program details, rewards, eligibility and payment schedule", () => {
    const main = openPage();
    expect(
      main.getByRole("heading", {
        level: 1,
        name: "Creator Funds Earn In Decentraland.",
      }),
    ).toBeTruthy();
    for (const name of [
      "How It Works",
      "What We Reward",
      "Payouts",
      "Eligibility",
      "Creator Funds: Beta Schedule",
      "More Ways To Earn",
      "Creator Funds Start November 15",
      "FAQ",
    ]) {
      expect(main.getByRole("heading", { level: 2, name })).toBeTruthy();
    }
    for (const text of [
      "$30,000",
      "USDC (ERC-20) on Ethereum mainnet.",
      "Are at least 18 years old.",
      "Cycle 1 · $10,000 · Payment by Dec 10",
      "Cycle 2 · $10,000 · Payment by Dec 23",
      "Cycle 3 · $10,000 · Payment by Jan 11, 2027",
    ]) {
      expect(main.getAllByText(text).length).toBeGreaterThan(0);
    }
    expect(
      main.getByRole("img", { name: "Decentraland community avatars" }),
    ).toBeTruthy();
  });

  it("links joining, rules, existing terms, downloads and support to their destinations", () => {
    const main = openPage("?utm_campaign=creator-fund");
    for (const link of screen.getAllByRole("link", {
      name: "Join from Creator Hub",
    })) {
      expect(link.getAttribute("href")).toBe("/download/creator-hub");
    }
    expect(
      main
        .getByRole("link", { name: "Download Creator Hub" })
        .getAttribute("href"),
    ).toBe("/download/creator-hub");
    expect(
      screen.getByRole("link", { name: "Rules" }).getAttribute("href"),
    ).toBe("https://docs.decentraland.org/creator/creator-fund/program-rules");
    expect(
      screen.getByRole("link", { name: "Terms" }).getAttribute("href"),
    ).toBe("/creator-fund-terms");
    expect(
      main.getByRole("link", { name: "See Terms" }).getAttribute("href"),
    ).toBe("/creator-fund-terms");
    expect(
      main
        .getByRole("link", { name: "creatorfund@decentraland.org" })
        .getAttribute("href"),
    ).toBe("mailto:creatorfund@decentraland.org");
    for (const platform of ["Android", "iOS", "Windows", "Mac"]) {
      expect(
        within(main.getByRole("link", { name: platform })).getByRole("img", {
          name: platform,
        }),
      ).toBeTruthy();
    }
    const android = new URL(
      main.getByRole("link", { name: "Android" }).getAttribute("href")!,
    );
    expect(android.searchParams.get("utm_campaign")).toBe("creator-fund");
    expect(
      new URLSearchParams(android.searchParams.get("referrer")!).get(
        "utm_campaign",
      ),
    ).toBe("creator-fund");
    for (const platform of ["Windows", "Mac"])
      expect(
        main.getByRole("link", { name: platform }).getAttribute("href"),
      ).toBe("/download");
    expect(main.getByRole("link", { name: "iOS" }).getAttribute("href")).toBe(
      "https://apps.apple.com/app/apple-store/id6478403840?pt=126284288&ct=Decentraland%20Home%20iOS&mt=8",
    );
  });

  it("opens the reused FAQ answers with the keyboard and closes the previous answer", async () => {
    const user = userEvent.setup();
    const main = openPage();
    for (const faq of CREATOR_FUND_FAQ)
      expect(
        main
          .getByRole("button", { name: faq.question })
          .getAttribute("aria-expanded"),
      ).toBe("false");
    const first = main.getByRole("button", {
      name: CREATOR_FUND_FAQ[0].question,
    });
    first.focus();
    await user.keyboard("{Enter}");
    expect(
      main.getByRole("region", { name: CREATOR_FUND_FAQ[0].question })
        .textContent,
    ).toBe(CREATOR_FUND_FAQ[0].answer);
    await user.click(main.getByRole("button", { name: "Do Worlds Count?" }));
    expect(first.getAttribute("aria-expanded")).toBe("false");
    expect(
      main.getByRole("region", { name: "Do Worlds Count?" }).textContent,
    ).toBe("Yes. Scenes in Genesis City and Worlds both count.");
  });

  it("provides section anchors and the page's own navigation", () => {
    openPage();
    const nav = within(
      screen.getByRole("navigation", { name: "Creator Funds sections" }),
    );
    for (const [label, id] of [
      ["How it works", "how"],
      ["Payouts", "payouts"],
      ["Eligibility", "eligibility"],
      ["Dates", "dates"],
      ["FAQ", "faq"],
    ]) {
      expect(nav.getByRole("link", { name: label }).getAttribute("href")).toBe(
        `#${id}`,
      );
      expect(document.getElementById(id!)).toBeTruthy();
    }
    expect(screen.queryByRole("banner", { name: "Decentraland" })).toBeNull();
    expect(screen.getByRole("contentinfo")).toBeTruthy();
  });

  it("closes the phone menu after choosing a section", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query.includes("max-width"),
      addEventListener() {},
      removeEventListener() {},
    }));
    const user = userEvent.setup();
    openPage();
    const toggle = screen.getByRole("button", { name: "Open menu" });
    await user.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    const menu = screen.getByRole("dialog");
    expect(
      within(menu)
        .getByRole("link", { name: "Join from Creator Hub" })
        .getAttribute("href"),
    ).toBe("/download/creator-hub");
    await user.click(within(menu).getByRole("link", { name: "Dates" }));
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(toggle);
  });

  it("sets the social card and canonical address", () => {
    const tags = meta({
      matches: [
        { id: "root", loaderData: { publicPageBase: "https://dcl.dev" } },
      ],
    } as unknown as Parameters<typeof meta>[0]);
    expect(tags).toContainEqual({
      tagName: "link",
      rel: "canonical",
      href: "https://dcl.dev/creator-fund",
    });
    for (const name of ["og:image", "twitter:image"]) {
      expect(tags).toContainEqual({
        ...(name === "og:image" ? { property: name } : { name }),
        content:
          "https://cdn.decentraland.org/@dcl/sites/0.79.1-42864292937.commit-3d85c0e/images/creator-fund-share.jpg",
      });
    }
    expect(tags).toContainEqual({ title: "Creator Funds | Decentraland" });
    expect(tags).toContainEqual({
      name: "description",
      content:
        "Rewards for experiences that attract and keep real players. $30,000 pool shared across three cycles, paid in USDC. Beta Season starts Nov 15.",
    });
  });
});
