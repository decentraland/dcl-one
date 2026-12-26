export interface Props {
  viewport: React.RefObject<HTMLElement | null>;
  /** Whether dragging over the viewport selects an area (Bevy only). */
  areaSelect: boolean;
  onResetCamera: () => void;
  onZoomIn: () => void;
  onZoomOut: () => void;
}
