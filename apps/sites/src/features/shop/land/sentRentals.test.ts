// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";

import { rentalListing } from "./fixtures";
import { dropSentRental, keepSentRental, resetSentRentalsForTests, useSentRental } from "./sentRentals";

afterEach(resetSentRentalsForTests);

it("keeps the last one sent for a rental when an earlier one is let go", () => {
  const rental = rentalListing();
  const { result } = renderHook(() => useSentRental(rental.id));
  expect(result.current).toBeUndefined();
  act(() => keepSentRental({ kind: "claim", rental, txHash: "0x1", from: {} }));
  act(() => keepSentRental({ kind: "claim", rental, txHash: "0x2", from: {} }));
  act(() => dropSentRental(rental.id, "0x1"));
  expect(result.current?.txHash).toBe("0x2");
  act(() => dropSentRental(rental.id, "0x2"));
  expect(result.current).toBeUndefined();
});
