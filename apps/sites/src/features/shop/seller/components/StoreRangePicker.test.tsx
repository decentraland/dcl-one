// @vitest-environment jsdom
import "../../test-setup";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { StoreRange } from "@shop/market/storeRange";
import StoreRangePicker from "./StoreRangePicker";

const NOW = new Date(2026, 11, 15, 18, 30).getTime();
const at = (year: number, month: number, day: number) => new Date(year, month - 1, day).getTime();

describe("StoreRangePicker", () => {
  const onChange = vi.fn<(range: StoreRange) => void>();
  let user: UserEvent;

  beforeEach(() => {
    onChange.mockClear();
    vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
    user = userEvent.setup();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function open(range: StoreRange, label: string) {
    render(<StoreRangePicker range={range} onChange={onChange} />);
    await user.click(within(screen.getByRole("group", { name: "Period" })).getByRole("button", { name: label }));
    return within(screen.getByRole("dialog", { name: label }));
  }
  type Picker = Awaited<ReturnType<typeof open>>;
  const shown = (picker: Picker, name: string) => picker.getByRole<HTMLSelectElement>("combobox", { name }).selectedOptions[0]?.text;

  it("should open on the period in force, with its preset marked", async () => {
    const picker = await open({ key: "30d" }, "Last 30 days");
    expect(picker.getByRole("button", { name: "Last 30 days" })).toHaveAttribute("aria-pressed", "true");
    expect(picker.getByText("Nov 16 – Dec 15, 2026")).toBeVisible();
    expect([shown(picker, "Month"), shown(picker, "Year")]).toEqual(["November", "2026"]);
  });

  it.each([
    ["Last 7 days", "7d"],
    ["Last 90 days", "90d"],
    ["This year", "year"],
    ["All time", "all"],
  ] as const)("should apply %s as that preset, not as fixed days", async (label, key) => {
    const picker = await open({ key: "30d" }, "Last 30 days");
    await user.click(picker.getByRole("button", { name: label }));
    expect(onChange).not.toHaveBeenCalled();
    await user.click(picker.getByRole("button", { name: "Apply" }));
    expect(onChange).toHaveBeenCalledExactlyOnceWith({ key });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("should apply picked days as a custom period of local days, years back in two picks", async () => {
    const picker = await open({ key: "30d" }, "Last 30 days");
    await user.selectOptions(picker.getByRole("combobox", { name: "Year" }), "2022");
    await user.selectOptions(picker.getByRole("combobox", { name: "Month" }), "March");
    await user.click(picker.getByRole("button", { name: "Friday, March 4, 2022" }));
    await user.click(picker.getByRole("button", { name: "Saturday, April 9, 2022" }));
    await user.click(picker.getByRole("button", { name: "Apply" }));
    expect(onChange).toHaveBeenCalledExactlyOnceWith({ key: "custom", from: at(2022, 3, 4), to: at(2022, 4, 9) });
  });

  it("should keep days picked by hand fixed, even when they are also the last seven", async () => {
    const picker = await open({ key: "30d" }, "Last 30 days");
    await user.click(picker.getByRole("button", { name: "Wednesday, December 9, 2026" }));
    await user.click(picker.getByRole("button", { name: "Tuesday, December 15, 2026" }));
    await user.click(picker.getByRole("button", { name: "Apply" }));
    const custom = { key: "custom", from: at(2026, 12, 9), to: at(2026, 12, 15) } as const;
    expect(onChange).toHaveBeenCalledExactlyOnceWith(custom);
    cleanup();
    const reopened = await open(custom, "Dec 9 – Dec 15, 2026");
    expect(reopened.getByRole("button", { name: "Last 7 days" })).toHaveAttribute("aria-pressed", "false");
    await user.click(reopened.getByRole("button", { name: "Apply" }));
    expect(onChange).toHaveBeenLastCalledWith(custom);
  });

  it("should name a custom period by its days and open on them", async () => {
    const picker = await open({ key: "custom", from: at(2022, 3, 4), to: at(2022, 4, 9) }, "Mar 4 – Apr 9, 2022");
    expect([shown(picker, "Month"), shown(picker, "Year")]).toEqual(["March", "2022"]);
  });

  it("should offer no day after today and no year before 2020", async () => {
    const picker = await open({ key: "30d" }, "Last 30 days");
    expect(picker.getByRole("button", { name: "Tuesday, December 15, 2026" })).toBeEnabled();
    expect(picker.getByRole("button", { name: "Wednesday, December 16, 2026" })).toBeDisabled();
    const years = picker.getByRole<HTMLSelectElement>("combobox", { name: "Year" });
    expect([...years.options].map((option) => option.text)).toEqual(["2026", "2025", "2024", "2023", "2022", "2021", "2020"]);
  });

  it("should change nothing on Cancel", async () => {
    const picker = await open({ key: "30d" }, "Last 30 days");
    await user.click(picker.getByRole("button", { name: "Last 7 days" }));
    await user.click(picker.getByRole("button", { name: "Cancel" }));
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Last 30 days" })).toHaveFocus();
  });

  describe("on 7 January, when this year is also the last seven days", () => {
    beforeEach(() => {
      vi.setSystemTime(new Date(2026, 0, 7, 18, 30));
    });

    it.each([
      ["This year", "year"],
      ["Last 7 days", "7d"],
    ] as const)("should apply %s as the one chosen, and reopen on it alone", async (label, key) => {
      const picker = await open({ key: "30d" }, "Last 30 days");
      await user.click(picker.getByRole("button", { name: label }));
      await user.click(picker.getByRole("button", { name: "Apply" }));
      expect(onChange).toHaveBeenCalledExactlyOnceWith({ key });
      cleanup();
      const reopened = await open({ key }, label);
      const pressed = ["Last 7 days", "Last 30 days", "Last 90 days", "This year", "All time"].filter((name) => reopened.getByRole("button", { name }).getAttribute("aria-pressed") === "true");
      expect(pressed).toEqual([label]);
    });
  });
});
