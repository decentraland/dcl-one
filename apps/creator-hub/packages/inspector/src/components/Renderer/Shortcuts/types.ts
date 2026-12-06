export interface Props {
  viewport: React.RefObject<HTMLElement | null>;
  onResetCamera: () => void;
  onZoomIn: () => void;
  onZoomOut: () => void;
}
