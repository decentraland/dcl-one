import InfoTooltip from '../../../ui/InfoTooltip/InfoTooltip';

// Presents an identifier readably: `activatedBy` -> "Activated By", `audioClipUrl` -> "Audio Clip Url".
export function formatLabel(name: string): string {
  const spaced = name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .trim();
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

export function labelWithTooltip(name: string, tooltip?: string) {
  const label = formatLabel(name);
  if (!tooltip) return label;
  return (
    <>
      {label} <InfoTooltip text={tooltip} />
    </>
  );
}
