import type { IEngine } from '@dcl/ecs';
import type { AssetData } from '@dcl/asset-packs';
import { findUnsupportedParams, parseLayout } from '../../script-params';

export type IncompatibleComponent = {
  name: string;
  reason: 'missing' | 'outdated-definition' | 'unsupported-script-param' | 'sdk-too-old';
};

/** The `@dcl/sdk` an asset needs (`minSdkVersion` in its data.json) and the one the scene has. */
export type SdkRequirement = {
  required?: string;
  /** Null or absent when the host can't tell, as in the standalone inspector. */
  installed?: string | null;
};

export type CompatibilityResult =
  | { compatible: true }
  | { compatible: false; incompatibleComponents: IncompatibleComponent[] };

/**
 * Checks that each component in an asset's composite exists in the engine at the expected schema
 * version. 'missing': no such component. 'outdated-definition': the base name exists but the
 * versioned name does not. Components only the scene's `@dcl/sdk` provides are checked via
 * `minSdkVersion` ('sdk-too-old').
 */
export function checkAssetCompatibility(
  composite: AssetData['composite'],
  engine: IEngine,
  sdk: SdkRequirement = {},
): CompatibilityResult {
  const incompatible: IncompatibleComponent[] = [];

  if (sdk.required && isSdkTooOld(sdk)) {
    incompatible.push({ name: `@dcl/sdk ${sdk.required}`, reason: 'sdk-too-old' });
  }

  for (const component of composite?.components ?? []) {
    const name = component.name;
    try {
      // Each versioned name (Actions, Actions-v1) is registered separately; an exact miss throws.
      engine.getComponent(name);
    } catch {
      // Distinguish: does any variant (base name) of this component exist?
      const baseName = name.replace(/-v\d+$/, '');
      let baseExists = false;
      try {
        engine.getComponent(baseName);
        baseExists = true;
      } catch {
        // base component doesn't exist at all
      }

      incompatible.push({
        name,
        reason: baseExists ? 'outdated-definition' : 'missing',
      });
    }
  }

  incompatible.push(...findUnsupportedScriptParams(composite));

  return incompatible.length === 0
    ? { compatible: true }
    : { compatible: false, incompatibleComponents: incompatible };
}

export function isSdkTooOld({ required, installed }: SdkRequirement): boolean {
  return !!required && !!installed && isOlderVersion(installed, required);
}

const VERSION = /^v?(\d+)\.(\d+)\.(\d+)/;

/** Compares major.minor.patch; a pre-release counts as its version, and an unreadable version is never older. */
function isOlderVersion(installed: string, required: string): boolean {
  const a = VERSION.exec(installed);
  const b = VERSION.exec(required);
  if (!a || !b) return false;
  for (let i = 1; i <= 3; i++) {
    const diff = Number(a[i]) - Number(b[i]);
    if (diff !== 0) return diff < 0;
  }
  return false;
}

const SCRIPT_COMPONENT = /^asset-packs::Script(-v\d+)?$/;

/** Script params in the composite whose type this editor can't render. */
function findUnsupportedScriptParams(composite: AssetData['composite']): IncompatibleComponent[] {
  const result: IncompatibleComponent[] = [];
  try {
    for (const component of composite?.components ?? []) {
      if (!SCRIPT_COMPONENT.test(component.name)) continue;
      for (const entry of Object.values(component.data ?? {})) {
        const scripts = entry?.json?.value;
        for (const script of Array.isArray(scripts) ? scripts : []) {
          const layout =
            typeof script?.layout === 'string' ? parseLayout(script.layout) : undefined;
          if (!layout) continue;
          const file = String(script.path ?? '')
            .split('/')
            .pop();
          for (const param of findUnsupportedParams(layout)) {
            result.push({ name: `${file}: ${param}`, reason: 'unsupported-script-param' });
          }
        }
      }
    }
  } catch (error) {
    console.warn('Failed to read the script params of an asset:', error);
    return [];
  }
  return result;
}
