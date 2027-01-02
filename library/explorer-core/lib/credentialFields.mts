// Anchored on the keyword (no leading wildcard prefix) to avoid quadratic backtracking on long
// backslash runs, and never matches across newlines so an unclosed quote stays single-line.
const FIELD_RE =
  /((?:access_token|refresh_token|auth_token|id_token|accesstoken|privatekey|private_key|signature|\bsig|\btoken|authorization|x-amz-signature|x-goog-signature)(?:\\*")?\s*[:=]\s*(?:Some\()?)((?:\\*"))(?:\\[^\r\n]|[^"\\\r\n])*?(?:\2|(?=\r|\n|$))/gi
const QUERY_RE = /((?:access_token|refresh_token|auth_token|id_token|accesstoken|privatekey|private_key|\btoken|signature|\bsig|x-amz-signature|x-goog-signature)\s*=\s*)(?!Some\(\\*")([^\s&#"'`\\<>)\]},;]+)/gi
const USERINFO_RE = /:\/\/([^\s/?#"'<>,)]+)@/g
const AUTH_RE = /((?:\bBearer|authorization[ \t]*[:=][ \t]*Basic)(?:[ \t]+|%20))([^\s&#"'`\\<>)\]},;]+)/gi

/** Redact credentials before a HUD log line or browser report leaves the client. */
export function scrubCredentialFields(text: string): string {
  const REDACTED = 'REDACTED'
  let out = text.replace(USERINFO_RE, `://${REDACTED}@`)
  out = out.replace(FIELD_RE, (match, prefix: string, quote: string) => {
    const endsWithQuote = match.endsWith(quote) && match.length >= prefix.length + quote.length * 2
    const inner = match.slice(prefix.length + quote.length, endsWithQuote ? match.length - quote.length : match.length)
    return inner.length === 0 ? match : `${prefix}${quote}${REDACTED}${endsWithQuote ? quote : ''}`
  })
  out = out.replace(QUERY_RE, `$1${REDACTED}`)
  out = out.replace(AUTH_RE, (match, prefix: string, _value: string, offset: number, input: string) => {
    const rest = input.slice(offset + prefix.length)
    if (/^token\s+expired$/i.test(rest) || /^(?:access_token|refresh_token|auth_token|id_token|accesstoken|private_?key|token|sig(?:nature)?|authorization|x-(?:amz|goog)-signature)\s*[:=]/i.test(rest)) return match
    return prefix + REDACTED
  })
  return out
}
