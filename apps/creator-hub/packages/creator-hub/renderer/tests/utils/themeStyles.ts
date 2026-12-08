import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const THEMES = join(__dirname, '../../src/themes');

// Read from disk: vitest stubs the import of a plain stylesheet.
const css = ['theme.css', 'ui3-bridge.css']
  .map(file => readFileSync(join(THEMES, file), 'utf8'))
  .join('\n');

export function mountThemeStyles(): () => void {
  const style = document.createElement('style');
  style.dataset.testTheme = '';
  style.textContent = css;
  document.head.append(style);
  return () => style.remove();
}
