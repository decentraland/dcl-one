/**
 * The editable model for a scene's `TouchScreenControls`, written to `src/mobile-hud.ts`.
 * Emit, parse and persistence live in `mobile-hud-emit.ts` / `mobile-hud-store.ts`.
 *
 * @module
 */

export const MOBILE_ACTIONS = [
  'IA_JUMP',
  'IA_POINTER',
  'IA_PRIMARY',
  'IA_SECONDARY',
  'IA_ACTION_3',
  'IA_ACTION_4',
  'IA_ACTION_5',
  'IA_ACTION_6',
] as const;

export type MobileAction = (typeof MOBILE_ACTIONS)[number];

export const MOBILE_ACTION_LABELS: Record<MobileAction, string> = {
  IA_JUMP: 'IA_JUMP',
  IA_POINTER: 'IA_POINTER',
  IA_PRIMARY: 'IA_PRIMARY (E)',
  IA_SECONDARY: 'IA_SECONDARY (F)',
  IA_ACTION_3: 'IA_ACTION_3 (1)',
  IA_ACTION_4: 'IA_ACTION_4 (2)',
  IA_ACTION_5: 'IA_ACTION_5 (3)',
  IA_ACTION_6: 'IA_ACTION_6 (4)',
};

export interface MobileButtonConfig {
  hide: boolean;
  icon?: string;
}

export interface MobileHudConfig {
  hideJoystick: boolean;
  hideCrosshair: boolean;
  mainAction: MobileAction;
  buttons: Record<MobileAction, MobileButtonConfig>;
}

export const DEFAULT_MAIN_ACTION: MobileAction = 'IA_JUMP';

export function defaultMobileHudConfig(): MobileHudConfig {
  const buttons = {} as Record<MobileAction, MobileButtonConfig>;
  for (const action of MOBILE_ACTIONS) buttons[action] = { hide: false };
  return {
    hideJoystick: false,
    hideCrosshair: false,
    mainAction: DEFAULT_MAIN_ACTION,
    buttons,
  };
}

export function isDefaultMobileHudConfig(config: MobileHudConfig): boolean {
  if (config.hideJoystick || config.hideCrosshair) return false;
  if (config.mainAction !== DEFAULT_MAIN_ACTION) return false;
  return MOBILE_ACTIONS.every(action => {
    const button = config.buttons[action];
    return !button.hide && button.icon === undefined;
  });
}

export function allActionsHidden(config: MobileHudConfig): boolean {
  return MOBILE_ACTIONS.every(action => config.buttons[action].hide);
}

export function withAllActionsHidden(config: MobileHudConfig, hide: boolean): MobileHudConfig {
  const buttons = {} as Record<MobileAction, MobileButtonConfig>;
  for (const action of MOBILE_ACTIONS) buttons[action] = { ...config.buttons[action], hide };
  return { ...config, buttons };
}
