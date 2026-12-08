export type FieldKind =
  | 'length'
  | 'length-vec'
  | 'number'
  | 'string'
  | 'color'
  | 'enum'
  | 'boolean'
  | 'string-array'
  | 'index'
  | 'callback'
  | 'fill'
  | 'text-align'
  | 'text-wrap'
  | 'align-preset'
  | 'position-mode'
  | 'flow'
  | 'alignment'
  | 'resize'
  | 'overflow-scroll'
  | 'overflow-clip'
  | 'box-model'
  | 'uv-region'
  | 'border-rect';

export interface EnumOption {
  value: number;
  label: string;
}

export interface VecSubField {
  path: string;
  leftLabel: string;
}

export interface FieldConfig {
  label?: string;
  componentId: string;
  path: string;
  kind: FieldKind;
  options?: EnumOption[];
  subFields?: VecSubField[];
  facadeSubFields?: (componentValue: Record<string, unknown> | null) => VecSubField[];
  aspectLockable?: boolean;
  toDisplay?: (sourceValue: number) => number;
  fromDisplay?: (displayValue: number) => number;
  suffix?: string;
  half?: boolean;
  bindable?: boolean;
  mixable?: boolean;
  writeAll?: string[];
  disabledWhen?: (componentValue: Record<string, unknown>) => boolean;
  hideOnRoot?: boolean;
  hiddenWhen?: (componentValue: Record<string, unknown>) => boolean;
  sanitize?: (value: string) => string;
  strictTypes?: string[];
  info?: string;
  box?: 'padding' | 'margin';
  core?: boolean;
  inlineAdd?: boolean;
  addAlso?: Record<string, unknown>;
  defaultValue?: number;
}

export interface NodeFieldConfig {
  groups: { title: string; fields: FieldConfig[] }[];
}
