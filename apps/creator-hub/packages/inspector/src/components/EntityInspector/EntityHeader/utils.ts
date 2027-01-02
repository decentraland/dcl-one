import type { ComponentRules, TooltipConfig } from './types';

import { allOf, anyOf, t } from '../../../lib/i18n';

export const getComponentName = (
  componentId: number,
  availableComponents: Array<{ id: number; name: string }>,
): string => {
  const component = availableComponents.find(c => c.id === componentId);
  return component?.name || t('Unknown Component');
};

export const isDisabled = (
  componentId: number,
  rules: ComponentRules,
  attachedComponents: Set<number>,
): boolean => {
  // If component is already on entity, disable it
  if (attachedComponents.has(componentId)) {
    return true;
  }

  // If requires is defined, evaluate the requirements
  // Nested arrays use OR logic within, AND logic between groups
  // Flat array uses AND logic for all
  if (rules.requires) {
    const allGroupsSatisfied = rules.requires.every((group: number | number[]) =>
      Array.isArray(group)
        ? group.some((id: number) => attachedComponents.has(id))
        : attachedComponents.has(group),
    );
    if (!allGroupsSatisfied) return true;
  }

  // If conflictsWith is defined, check if ANY conflicting component is present
  if (rules.conflictsWith) {
    const hasConflict = rules.conflictsWith.some((id: number) => attachedComponents.has(id));
    if (hasConflict) return true;
  }

  return false;
};

const formatRequirementMessage = (
  rules: ComponentRules,
  attachedComponents: Set<number>,
  availableComponents: Array<{ id: number; name: string }>,
): string => {
  if (!rules.requires) return '';

  const requirementParts = rules.requires.map((group: number | number[]) => {
    if (Array.isArray(group)) {
      const names = group.map(id => getComponentName(id, availableComponents));
      if (names.length === 1) return names[0];
      return t('either {components}', { components: anyOf.format(names) });
    }
    return getComponentName(group, availableComponents);
  });

  return t('You must have {components} to use this component.', {
    components: allOf.format(requirementParts),
  });
};

const formatConflictMessage = (
  rules: ComponentRules,
  attachedComponents: Set<number>,
  availableComponents: Array<{ id: number; name: string }>,
): string => {
  if (!rules.conflictsWith) return '';

  const conflictingNames = rules.conflictsWith
    .filter((id: number) => attachedComponents.has(id))
    .map((id: number) => getComponentName(id, availableComponents));

  return t('This component cannot be used with {components}.', {
    components: anyOf.format(conflictingNames),
  });
};

export const getTooltip = (
  componentId: number,
  config: TooltipConfig,
  rules: ComponentRules,
  attachedComponents: Set<number>,
  availableComponents: Array<{ id: number; name: string }>,
): { text: string; link?: string } => {
  // If already on entity
  if (attachedComponents.has(componentId)) {
    return {
      text: t(
        'This component is already added. An entity can only have one copy of each component.',
      ),
    };
  }

  // If disabled due to missing requirements
  if (rules.requires) {
    const allGroupsSatisfied = rules.requires.every((group: number | number[]) =>
      Array.isArray(group)
        ? group.some((id: number) => attachedComponents.has(id))
        : attachedComponents.has(group),
    );
    if (!allGroupsSatisfied) {
      return {
        text:
          config.disabledMessage ||
          formatRequirementMessage(rules, attachedComponents, availableComponents),
      };
    }
  }

  // If disabled due to conflicts
  if (rules.conflictsWith) {
    const hasConflict = rules.conflictsWith.some((id: number) => attachedComponents.has(id));
    if (hasConflict) {
      return {
        text:
          config.disabledMessage ||
          formatConflictMessage(rules, attachedComponents, availableComponents),
      };
    }
  }

  // Component is enabled, show normal description
  return { text: config.description, ...(config.link && { link: config.link }) };
};

export const getComponentConfig = (
  componentId: number,
  config: TooltipConfig,
  rules: ComponentRules,
  attachedComponents: Set<number>,
  availableComponents: Array<{ id: number; name: string }>,
) => ({
  disabled: isDisabled(componentId, rules, attachedComponents),
  tooltip: getTooltip(componentId, config, rules, attachedComponents, availableComponents),
});
