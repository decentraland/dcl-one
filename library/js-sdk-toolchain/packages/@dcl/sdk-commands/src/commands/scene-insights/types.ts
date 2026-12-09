// Response shapes of the scene insights service (catalyst-scene-insights).

export interface LogEntry {
  id: string
  timestamp: string
  level: 'debug' | 'info' | 'warn' | 'error'
  source: 'scene' | 'engine' | 'stderr' | 'unknown'
  executionId: string
  entityId: string
  message: string
  truncated: boolean
}

export interface LogSearchResult {
  sceneKey: string
  logs: LogEntry[]
  nextCursor: string | null
  retentionStart: string
}

export interface Execution {
  executionId: string
  entityId: string
  firstSeen: string
  lastSeen: string
  instanceId: string
  logLines: number
}

export interface ExecutionsResult {
  sceneKey: string
  executions: Execution[]
  /** Whether more executions exist than the service returns (1000) */
  truncated?: boolean
  retentionStart: string
}

export interface MetricName {
  name: string
  type: 'gauge' | 'sum'
  unit: string
}

export interface MetricNamesResult {
  sceneKey: string
  from: string
  to: string
  metrics: MetricName[]
  /** Whether more metrics exist than the service returns (1000) */
  truncated?: boolean
}

export interface GaugePoint {
  t: string
  avg: number | null
  max: number | null
}

export interface SumPoint {
  t: string
  sum: number | null
  rate: number | null
}

export interface MetricSeries {
  sceneKey: string
  metric: string
  type: 'gauge' | 'sum' | null
  unit: string
  rateUnit?: string
  stepSeconds: number
  from: string
  to: string
  points: Array<GaugePoint | SumPoint>
}
