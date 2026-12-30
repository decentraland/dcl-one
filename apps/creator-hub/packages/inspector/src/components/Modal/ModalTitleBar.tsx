import { IoClose } from 'react-icons/io5';

import { t } from '../../lib/i18n';

type Props = {
  title: string;
  onClose: () => void;
  /** Keeps the close button from closing the modal, while work that must finish is running. */
  closeDisabled?: boolean;
};

/** The title bar of a `Modal--glow` modal: its title and the button that closes it. */
export function ModalTitleBar({ title, onClose, closeDisabled }: Props) {
  return (
    <header className="ModalTitleBar">
      <h2>{title}</h2>
      <button
        type="button"
        className="CloseButton"
        aria-label={t('Close')}
        onClick={onClose}
        disabled={closeDisabled}
      >
        <IoClose size={22} />
      </button>
    </header>
  );
}
