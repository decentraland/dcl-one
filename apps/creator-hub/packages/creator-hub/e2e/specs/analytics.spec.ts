import { expect, test } from '@playwright/test';
import type { ElectronApplication, Page } from 'playwright';
import { launchApp } from '../helpers/app';
import { Auth } from '../pages/Auth';

const ANALYTICS_LINK = 'a.menu-item[href="/analytics"]';
const SIGN_IN_CARD = '.SignInCard';
const LOADER = '.AnalyticsPage .Loader';

let electronApp: ElectronApplication;
let cleanup: () => void;
let page: Page;

test.describe.configure({ mode: 'serial' });

test.describe('analytics (signed out)', { tag: '@offline' }, () => {
  test.beforeAll(async () => {
    ({ electronApp, cleanup } = await launchApp());
    page = await electronApp.firstWindow();

    /*
     * Analytics is dark behind `creatorhub-analytics`, so the flag service is stubbed via `addInitScript`.
     * `page.route` would drop the flags: they are fetched with credentials, and a response without CORS
     * headers is rejected.
     */
    await page.addInitScript(() => {
      const w = window as any;
      const realFetch = w.fetch.bind(w);
      w.fetch = async (input: any, init?: any) => {
        const url = typeof input === 'string' ? input : (input?.url ?? String(input));
        if (url.includes('creatorhub.json')) {
          return new Response(
            JSON.stringify({ flags: { 'creatorhub-analytics': true }, variants: {} }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return realFetch(input, init);
      };
    });
    await page.reload();
    await new Auth(page).waitUntilReady();
  });

  test.afterAll(async () => {
    await electronApp?.close().catch(() => undefined);
    cleanup?.();
  });

  test('shows the Analytics entry once the flag is on', async () => {
    await page.waitForSelector(ANALYTICS_LINK, { state: 'visible' });

    expect(await page.locator(ANALYTICS_LINK).isVisible()).toBe(true);
  });

  test('offers to sign in instead of spinning forever', async () => {
    await page.locator(ANALYTICS_LINK).click();
    await page.waitForSelector('main.AnalyticsPage', { state: 'visible' });

    await page.waitForSelector(SIGN_IN_CARD, { state: 'visible' });
    expect(await page.locator(`${SIGN_IN_CARD} .SignInButton`).isVisible()).toBe(true);
    expect(await page.locator(LOADER).count(), 'a spinner with nothing in flight').toBe(0);
  });

  test('tells the creator what signing in is for', async () => {
    expect(await page.locator(`${SIGN_IN_CARD} .CardTitle`).innerText()).toMatch(/analytics/i);
  });

  test('keeps its styling outside ManagePage', async () => {
    const padding = await page
      .locator(SIGN_IN_CARD)
      .evaluate(el => getComputedStyle(el).paddingTop);

    expect(padding).toBe('64px');
  });
});
