import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { expect } from "vitest";

/** Presses "Pay the fee yourself" once the fee was read, or couldn't be: until then it waits. */
export async function payTheFee(scope: HTMLElement = document.body): Promise<void> {
  const button = await within(scope).findByRole("button", { name: "Pay the fee yourself" });
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);
}

/** The choice's button for paying, once it can be pressed. */
export async function readyToPay(): Promise<HTMLElement> {
  const button = await screen.findByRole("button", { name: "Pay the fee yourself" });
  await waitFor(() => expect(button).toBeEnabled());
  return button;
}
