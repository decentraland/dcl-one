import React from 'react';

import { parseAnsi } from '../../lib/logic/ansi';

/**
 * One preview log line, rendered as styled spans. Shared with the detached console window
 * through `dist/ansi-entrypoint.js`. Memoized: entries are immutable, so each line is parsed once.
 * The outer span stays a single element for each console's `> span` rule.
 */
export const AnsiLine = React.memo(function AnsiLine({ text }: { text: string }) {
  return (
    <span>
      {parseAnsi(text).map((segment, index) => {
        const { text: content, ...style } = segment;
        return (
          <span
            key={index}
            style={style}
          >
            {content}
          </span>
        );
      })}
    </span>
  );
});
