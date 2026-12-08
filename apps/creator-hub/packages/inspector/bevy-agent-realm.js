/**
 * The contract between the Bevy editor-agent's exported realm and its server. The export
 * writes an `__ORIGIN__` placeholder into `about`, and the server swaps in the real origin
 * per request, since the port is only known at start-up. The exporter, the dev proxy and
 * the Creator Hub's inspector server must agree on it. CH keeps its own copy, so change all
 * three together: a mismatch does not throw, it silently serves the placeholder.
 *
 * Plain CommonJS because build.js is a plain node script.
 */

const ORIGIN_PLACEHOLDER = '__ORIGIN__';

const REALM_NAME = 'bevy-agent';

const SERVED_DIR = 'bevy-agent';

const AGENT_BASE_URL = `http://${ORIGIN_PLACEHOLDER}/${SERVED_DIR}/`;

const ABOUT_URL_PATH = `/${SERVED_DIR}/${REALM_NAME}/about`;

const ABOUT_FILE_PARTS = [SERVED_DIR, REALM_NAME, 'about'];

function rewriteAboutOrigin(contents, origin) {
  return contents.replaceAll(ORIGIN_PLACEHOLDER, origin);
}

module.exports = {
  ABOUT_FILE_PARTS,
  ABOUT_URL_PATH,
  AGENT_BASE_URL,
  ORIGIN_PLACEHOLDER,
  REALM_NAME,
  SERVED_DIR,
  rewriteAboutOrigin,
};
