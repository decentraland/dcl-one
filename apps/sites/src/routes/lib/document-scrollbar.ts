import { webScrollbarClassName } from "@dcl/one-ui";

export function documentScrollbarClass(path: string): string | undefined {
  return /^\/(?:profile|events\/(?:new-event|edit-event))(?:\/|$)/.test(path) ? webScrollbarClassName : undefined;
}
