import { expect, test } from '@playwright/test';
import type { ElectronApplication, Page } from 'playwright';
import { launchApp } from '../helpers/app';
import { Auth } from '../pages/Auth';

const PLACES_LINK = '[data-testid="navbar-menu-places"]';
const SIGN_IN_CARD = '.SignInCard';

let electronApp: ElectronApplication;
let cleanup: () => void;
let page: Page;

test.describe.configure({ mode: 'serial' });

/**
 * The Places page while signed out. The places fetch is gated on being signed in, so the page
 * must offer to sign in rather than show a spinner that nothing will resolve. Covered here
 * rather than in a component test because only a real render proves the card's styles apply.
 */
test.describe('places (signed out)', { tag: '@offline' }, () => {
  test.beforeAll(async () => {
    ({ electronApp, cleanup } = await launchApp());
    page = await electronApp.firstWindow();
    await new Auth(page).waitUntilReady();
  });

  test.afterAll(async () => {
    await electronApp?.close().catch(() => undefined);
    cleanup?.();
  });

  test('shows the Places entry in the navigation', async () => {
    await page.waitForSelector(PLACES_LINK, { state: 'visible' });

    expect(await page.locator(PLACES_LINK).isVisible()).toBe(true);
  });

  test('offers to sign in instead of spinning forever', async () => {
    await page.locator(PLACES_LINK).click();
    await page.getByRole('heading', { level: 1, name: 'Places' }).waitFor();

    await page.waitForSelector(SIGN_IN_CARD, { state: 'visible' });
    expect(await page.locator(`${SIGN_IN_CARD} .SignInButton`).isVisible()).toBe(true);
    expect(await page.locator('main .Loader').count(), 'a spinner with nothing in flight').toBe(0);
  });

  test('tells the creator what signing in is for', async () => {
    expect(await page.locator(`${SIGN_IN_CARD} .CardTitle`).innerText()).toMatch(/places/i);
  });

  test('keeps the sign-in card styled', async () => {
    const padding = await page
      .locator(SIGN_IN_CARD)
      .evaluate(el => getComputedStyle(el).paddingTop);

    expect(padding).toBe('64px');
  });
});
