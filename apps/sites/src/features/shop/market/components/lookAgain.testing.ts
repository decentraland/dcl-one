import { fireEvent } from "@testing-library/react";

/** The next screen once the window is looked at again: over and over, since a dialog starts to listen a moment after it says what it waits for. */
export async function onceLookedAt<T>(next: () => Promise<T>): Promise<T> {
  const looking = setInterval(() => fireEvent.focus(window), 20);
  try {
    return await next();
  } finally {
    clearInterval(looking);
  }
}
