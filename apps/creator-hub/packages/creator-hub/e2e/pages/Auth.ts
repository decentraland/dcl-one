import type { Page } from 'playwright';

export class Auth {
  private readonly signInButton = '[data-testid="user-menu-sign-in"]';
  private readonly avatarButton = '[data-testid="user-menu-avatar-button"]';
  private readonly signOutMenuItem = '[data-testid="user-menu-sign-out"]';
  private readonly userMenu = '#UserMenu';
  private readonly signInPage = '[data-testid="sign-in-page"]';

  constructor(private readonly page: Page) {}

  async waitUntilReady() {
    await this.page.waitForSelector('#app main.Main', { state: 'visible' });
  }

  async clickSignIn() {
    await this.page.locator(this.signInButton).click();
  }

  isSignInButtonVisible() {
    return this.page.locator(this.signInButton).isVisible();
  }

  async waitForSignInPage() {
    await this.page.waitForSelector(this.signInPage, { state: 'visible' });
  }

  isSignInPageVisible() {
    return this.page.locator(this.signInPage).isVisible();
  }

  async waitForSignedIn() {
    await this.page.waitForSelector(this.avatarButton, { state: 'visible' });
  }

  isSignedIn() {
    return this.page.locator(this.avatarButton).isVisible();
  }

  async becomesSignedIn(timeout: number) {
    try {
      await this.page.waitForSelector(this.avatarButton, { state: 'visible', timeout });
      return true;
    } catch {
      return false;
    }
  }

  async signOut() {
    await this.page.locator(this.avatarButton).click();
    await this.page.waitForSelector(this.userMenu, { state: 'visible' });
    await this.page.locator(this.signOutMenuItem).click();
  }
}
