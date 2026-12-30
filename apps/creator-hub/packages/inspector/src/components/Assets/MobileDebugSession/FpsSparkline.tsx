import React from 'react';
import type { PerfSnapshot } from '../../../lib/logic/mobile-debug-store';

import { t } from '../../../lib/i18n';

function FpsSparkline({ history }: { history: PerfSnapshot[] }) {
  if (history.length < 2) return null;
  const values = history.map(h => h.fps);
  const max = Math.max(...values, 1);
  return (
    <div className="SceneMonitor-sparkline">
      {values.map((v, i) => (
        <div
          key={i}
          className="SceneMonitor-bar"
          style={{ height: `${(v / max) * 100}%` }}
          title={t('{v} FPS', { v: v.toFixed(1) })}
        />
      ))}
    </div>
  );
}

export default FpsSparkline;
