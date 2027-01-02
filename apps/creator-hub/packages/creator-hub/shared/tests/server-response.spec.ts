import { describe, expect, it } from 'vitest';

import { getHttpStatus, toReadableError } from '../server-response';

const CLOUDFLARE_504 = `<!DOCTYPE html>
<!--[if lt IE 7]> <html class="no-js ie6 oldie" lang="en-US"> <![endif]-->
<html class="no-js" lang="en-US">
<head><title>dcl.dev | 504: Gateway time-out</title><meta charset="UTF-8" /></head>
<body><h1>Gateway time-out</h1>
<span>Cloudflare Ray ID: <strong class="font-semibold">0123456789abcdef</strong></span>
<span id="cf-footer-ip">192.0.2.1</span><script>(function(){})();</script></body>
</html>`;

describe('toReadableError', () => {
  describe('when the text embeds a Cloudflare page', () => {
    it('should keep the text around it and sum the page up', () => {
      expect(
        toReadableError(
          `Could not upload content: Server responded with status 504: ${CLOUDFLARE_504}\n Retry in 120 s.`,
        ),
      ).toBe(
        'Could not upload content: Server responded with status 504: Gateway time-out (Cloudflare Ray ID: 0123456789abcdef). Retry in 120 s.',
      );
    });
  });

  describe('when nothing but the page names the status', () => {
    it('should take the status from an nginx title', () => {
      const page =
        '<html>\r\n<head><title>502 Bad Gateway</title></head>\r\n<body><h1>502 Bad Gateway</h1></body>\r\n</html>';
      expect(toReadableError(`Could not upload content: ${page}`)).toBe(
        'Could not upload content: HTTP 502: Bad Gateway.',
      );
    });
  });

  describe('when the page is cut short and has no title', () => {
    it('should say the server sent an error page', () => {
      expect(toReadableError('<html><body><div>Oops')).toBe('The server sent an error page.');
    });
  });

  describe.each([
    ['a list of errors', '{"errors":["Too big","Wrong parcel"]}', 'Failed: Too big\nWrong parcel'],
    ['a message', '{"error":"Bad request","message":"Name is taken"}', 'Failed: Name is taken'],
    ['a nested error', '{"error":{"type":"x","message":"Overloaded"}}', 'Failed: Overloaded'],
    ['no message', '{"ok":false}', 'Failed: {"ok":false}'],
  ])('when the text embeds JSON with %s', (_, body, expected) => {
    it('should show the messages it carries', () => {
      expect(toReadableError(`Failed: ${body}`)).toBe(expected);
    });
  });

  describe('when the text embeds no server answer', () => {
    it('should leave it as it is', () => {
      const text = 'src/index.ts:3: function main() { return <Foo }';
      expect(toReadableError(text)).toBe(text);
    });
  });
});

describe('getHttpStatus', () => {
  it.each([
    ['Server responded with status 504: Gateway', 504],
    ['Failed to delete (status 502): Bad Gateway', 502],
    ['HTTP 413: Request Entity Too Large', 413],
    ['The file has 504 bytes', undefined],
  ])('should read the status of "%s"', (text, expected) => {
    expect(getHttpStatus(text)).toBe(expected);
  });
});
