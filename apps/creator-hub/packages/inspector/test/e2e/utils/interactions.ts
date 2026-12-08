import type { Locator } from 'playwright';
import { sleep } from './sleep';

export interface RetryOptions {
  retries?: number;
  gap?: number;
}

export async function actUntil(
  action: () => Promise<unknown>,
  verify: () => Promise<unknown>,
  { retries = 3, gap = 150 }: RetryOptions = {},
): Promise<void> {
  let lastActionError: unknown;
  let lastVerifyError: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      await action();
    } catch (error) {
      lastActionError = error;
    }
    try {
      await verify();
      return;
    } catch (error) {
      lastVerifyError = error;
    }
    if (attempt < retries) {
      await sleep(gap * (attempt + 1));
    }
  }
  const describe = (error: unknown) =>
    error instanceof Error ? error.message : String(error ?? 'none');
  throw new Error(
    `actUntil: outcome not observed after ${retries + 1} attempt(s). ` +
      `action: ${describe(lastActionError)}; verify: ${describe(lastVerifyError)}`,
  );
}

export interface OpenThenSelectOptions extends RetryOptions {
  opened?: () => Promise<unknown>;
  triggerButton?: 'left' | 'right';
  reset?: () => Promise<unknown>;
}

export async function openThenSelect(
  trigger: Locator,
  item: Locator,
  effect: () => Promise<unknown>,
  { opened, triggerButton = 'left', reset, retries, gap }: OpenThenSelectOptions = {},
): Promise<void> {
  await actUntil(
    async () => {
      if (reset) await reset();
      await trigger.click({ button: triggerButton });
      if (opened) await opened();
      await item.click();
    },
    effect,
    { retries, gap },
  );
}

export async function revealThenClick(
  row: Locator,
  button: Locator,
  effect: () => Promise<unknown>,
  { retries, gap }: RetryOptions = {},
): Promise<void> {
  await actUntil(
    async () => {
      await row.hover();
      await button.click();
    },
    effect,
    { retries, gap },
  );
}
