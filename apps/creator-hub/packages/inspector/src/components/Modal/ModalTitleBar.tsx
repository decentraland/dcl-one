import { IoClose } from 'react-icons/io5';

type Props = {
  title: string;
  onClose: () => void;
};

/** The title bar of a `Modal--glow` modal: its title and the button that closes it. */
export function ModalTitleBar({ title, onClose }: Props) {
  return (
    <header className="ModalTitleBar">
      <h2>{title}</h2>
      <button
        type="button"
        className="CloseButton"
        aria-label="Close"
        onClick={onClose}
      >
        <IoClose size={22} />
      </button>
    </header>
  );
}
