// Text that strangers can write, such as a scene's title, a player's name or a log line, made fit to
// print.

/** What moves the cursor, turns the reading order around or shows as nothing. */
const UNSEEN = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]|[\u{e0000}-\u{e007f}]/gu

export const printable = (text: string): string => text.replace(UNSEEN, '')

/** For a place inside a line: nothing in it can look like a line of its own. */
export const oneLine = (text: string): string => printable(text.replace(/[\s\u0085]+/g, ' ')).trim()
