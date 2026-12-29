import { useEffect, useRef, useState } from "react";

/**
 * The search as it is typed, sent on once it rests, without the spaces around it. A search changed elsewhere (Clear all, Back)
 * replaces it; its own, back from the address, doesn't: what was typed meanwhile stays, and goes next.
 */
export function useTypedSearch(value: string, onChange: (value: string) => void) {
  const [text, setText] = useState(value);
  const change = useRef(onChange);
  change.current = onChange;
  const sent = useRef(value);
  useEffect(() => {
    if (value !== sent.current) setText(value);
    sent.current = value;
  }, [value]);
  useEffect(() => {
    if (text.trim() === value) return;
    const id = setTimeout(() => {
      sent.current = text.trim();
      change.current(sent.current);
    }, 400);
    return () => clearTimeout(id);
  }, [text, value]);
  return [text, setText] as const;
}
