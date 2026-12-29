// @vitest-environment jsdom
import "../test-setup";
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import LandManaModal, { LAND_MANA_MODAL_KEY } from "./LandManaModal";

const renderModal = () => render(<LandManaModal />);

afterEach(() => {
  window.localStorage.removeItem(LAND_MANA_MODAL_KEY);
});

describe("LandManaModal", () => {
  it("explains that LAND is bought with MANA", async () => {
    renderModal();
    const dialog = await screen.findByRole("dialog", { name: "Buy LAND with MANA" });
    expect(dialog).toHaveTextContent("LAND can only be purchased with MANA, Decentraland's cryptocurrency.");
    expect(screen.queryByRole("button", { name: "Close" })).toBeNull();
  });

  it("closes on Explore lands and opens again on the next visit while the box is unticked", async () => {
    const first = renderModal();
    fireEvent.click(await screen.findByRole("button", { name: "Explore lands" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(window.localStorage.getItem(LAND_MANA_MODAL_KEY)).toBeNull();
    first.unmount();
    renderModal();
    expect(await screen.findByRole("dialog", { name: "Buy LAND with MANA" })).toBeInTheDocument();
  });

  it("stays closed on later visits once closed with Don't show this again ticked", async () => {
    const first = renderModal();
    fireEvent.click(await screen.findByRole("checkbox", { name: "Don’t show this again" }));
    fireEvent.click(screen.getByRole("button", { name: "Explore lands" }));
    expect(window.localStorage.getItem(LAND_MANA_MODAL_KEY)).toBe("1");
    first.unmount();
    renderModal();
    await Promise.resolve();
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
