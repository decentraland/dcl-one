import { useEffect, useRef, useState } from "react";

/** The search as it is typed, sent on once it rests. A search changed elsewhere (Clear all, Back) replaces it. */
export function useTypedSearch(value: string, onChange: (value: string) => void) {
  const [text, setText] = useState(value);
  const change = useRef(onChange);
  change.current = onChange;
  useEffect(() => setText(value), [value]);
  useEffect(() => {
    if (text.trim() === value) return;
    const id = setTimeout(() => change.current(text.trim()), 400);
    return () => clearTimeout(id);
  }, [text, value]);
  return [text, setText] as const;
}
