import React from 'react';
import type { PerfSnapshot } from '../../../lib/logic/mobile-debug-store';
import type * as mobileDebugStore from '../../../lib/logic/mobile-debug-store';
import { t } from '../../../lib/i18n';
import MetricRow from './MetricRow';
import FpsSparkline from './FpsSparkline';
import { fmt } from './utils';

interface MonitorViewProps {
  perf: PerfSnapshot | null;
  perfHistory: PerfSnapshot[];
  stats: ReturnType<typeof mobileDebugStore.getStats>;
}

function MonitorView({ perf, perfHistory, stats }: MonitorViewProps) {
  if (!perf) {
    return (
      <div className="SceneMonitor">
        <div className="SceneMonitor-empty">{t('Waiting for performance data...')}</div>
      </div>
    );
  }

  return (
    <div className="SceneMonitor">
      <div className="SceneMonitor-grid">
        <div className="SceneMonitor-card">
          <div className="SceneMonitor-cardTitle">{t('Rendering')}</div>
          <MetricRow
            label="FPS"
            value={fmt(perf.fps)}
          />
          <MetricRow
            label={t('Draw Calls')}
            value={fmt(perf.draw_calls, 0)}
          />
          <MetricRow
            label={t('Primitives')}
            value={fmt(perf.primitives, 0)}
          />
          <MetricRow
            label={t('Objects')}
            value={fmt(perf.objects_in_frame, 0)}
          />
        </div>
        <div className="SceneMonitor-card">
          <div className="SceneMonitor-cardTitle">{t('Memory')}</div>
          <MetricRow
            label={t('Godot Static')}
            value={fmt(perf.mem_static_mb)}
            unit="MB"
          />
          <MetricRow
            label={t('GPU VRAM')}
            value={fmt(perf.mem_gpu_mb)}
            unit="MB"
          />
          {perf.mem_rust_mb > 0 && (
            <MetricRow
              label={t('Rust Heap')}
              value={fmt(perf.mem_rust_mb)}
              unit="MB"
            />
          )}
        </div>
        <div className="SceneMonitor-card">
          <div className="SceneMonitor-cardTitle">{t('JavaScript')}</div>
          <MetricRow
            label={t('Heap Used')}
            value={fmt(perf.js_heap_used_mb)}
            unit="MB"
          />
          <MetricRow
            label={t('Heap Total')}
            value={fmt(perf.js_heap_total_mb)}
            unit="MB"
          />
          <MetricRow
            label={t('Heap Limit')}
            value={fmt(perf.js_heap_limit_mb)}
            unit="MB"
          />
          <MetricRow
            label={t('External')}
            value={fmt(perf.js_external_mb)}
            unit="MB"
          />
          <MetricRow
            label={t('Scenes')}
            value={String(perf.scene_count)}
          />
        </div>
        <div className="SceneMonitor-card">
          <div className="SceneMonitor-cardTitle">{t('Assets')}</div>
          <MetricRow
            label={t('Loading')}
            value={String(perf.assets_loading)}
          />
          <MetricRow
            label={t('Loaded')}
            value={perf.assets_loaded.toLocaleString()}
          />
          <MetricRow
            label={t('Download')}
            value={fmt(perf.download_speed_mbs)}
            unit="MB/s"
          />
        </div>
      </div>
      <div className="SceneMonitor-section">
        <div className="SceneMonitor-cardTitle">{t('FPS History')}</div>
        <FpsSparkline history={perfHistory} />
      </div>
      <div className="SceneMonitor-footer">
        <span>{t('{totalCrdt} CRDT', { totalCrdt: stats.totalCrdt.toLocaleString() })}</span>
        <span>{t('{tickCount} ticks', { tickCount: stats.tickCount.toLocaleString() })}</span>
        <span>{t('{totalOps} Ops', { totalOps: stats.totalOps.toLocaleString() })}</span>
        <span>
          {t('{totalConsole} Logs', { totalConsole: stats.totalConsole.toLocaleString() })}
        </span>
        <span>
          {t('{count, plural, one {# Session} other {# Sessions}}', { count: stats.sessions })}
        </span>
      </div>
    </div>
  );
}

export default MonitorView;
