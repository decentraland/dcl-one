import React, { useCallback, useState } from 'react';

import { t } from '../../../lib/i18n';

interface TickBarProps {
  maxTick: number;
  selectedTick: number | null;
  onSelectTick: (tick: number | null) => void;
  onReconstruct: () => void;
  isReconstructed: boolean;
}

function TickBar({
  maxTick,
  selectedTick,
  onSelectTick,
  onReconstruct,
  isReconstructed,
}: TickBarProps) {
  const [inputValue, setInputValue] = useState('');

  const handleClear = useCallback(() => {
    onSelectTick(null);
    setInputValue('');
  }, [onSelectTick]);

  return (
    <div className="TickBar">
      <span className="TickBar-label">{t('Tick:')}</span>
      <input
        className="TickBar-input"
        type="number"
        min={0}
        max={maxTick}
        placeholder={t('max {maxTick}', { maxTick })}
        value={selectedTick != null ? selectedTick : inputValue}
        onChange={e => {
          setInputValue(e.target.value);
          const n = parseInt(e.target.value, 10);
          if (!isNaN(n) && n >= 0) onSelectTick(n);
        }}
      />
      {selectedTick != null && (
        <>
          <button
            className="TickBar-btn"
            onClick={onReconstruct}
            title={t('Reconstruct entity state at this tick')}
          >
            {isReconstructed ? t('Viewing tick {tick}', { tick: selectedTick }) : t('Reconstruct')}
          </button>
          <button
            className="TickBar-btn TickBar-clear"
            onClick={handleClear}
            title={t('Back to live')}
          >
            {t('Live')}
          </button>
        </>
      )}
    </div>
  );
}

export default TickBar;
