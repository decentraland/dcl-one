import { useCallback, useState } from 'react';

import { ConfirmModal } from '../../Modal';
import { Input } from '../../Input';
import type { Props } from './types';

import './Edit.css';

export function Edit({ value, onCancel, onSubmit }: Props) {
  const [tmpValue, setTmpValue] = useState(value);
  const [isOpen, setIsOpen] = useState(false);

  const handleModalClose = useCallback(() => {
    setIsOpen(false);
    onCancel();
  }, []);

  const handleConfirm = useCallback(() => {
    setIsOpen(false);
    onSubmit(tmpValue);
  }, [tmpValue]);

  const handleChange = useCallback((value: string) => {
    setTmpValue(value);
  }, []);

  const handleBlur = useCallback(() => {
    setIsOpen(true);
  }, []);

  return (
    <>
      <ConfirmModal
        isOpen={isOpen && tmpValue !== value}
        title="Rename"
        confirmLabel="Rename"
        onConfirm={handleConfirm}
        onCancel={handleModalClose}
        className="EditTree"
      >
        Do you want to rename "{value}" to "{tmpValue}"?
      </ConfirmModal>
      <Input
        value={value}
        onCancel={onCancel}
        onSubmit={onSubmit}
        onChange={handleChange}
        onBlur={handleBlur}
      />
    </>
  );
}
