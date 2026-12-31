import { useEffect, useRef, useState } from 'react';
import { GeneralSearch } from '@dcl/one-ui';
import { MdClose as ClearIcon } from 'react-icons/md';
import { cx } from '../../lib/utils/cx';

type Props = {
  value: string;
  /** Names the field for assistive technology; on screen it only says "Search". */
  label: string;
  onChange: (value: string) => void;
  /** Wait this long after the last keystroke before reporting the change. */
  debounceMs?: number;
  className?: string;
};

export function AssetSearchField({ value, label, onChange, debounceMs = 0, className }: Props) {
  const [text, setText] = useState(value);
  const timer = useRef<ReturnType<typeof setTimeout>>();
  const lastReported = useRef(value);

  // Adopt resets coming from outside (breadcrumb clicks, "Clear") without fighting typing.
  useEffect(() => {
    if (value !== lastReported.current) {
      // A keystroke still waiting on the debounce would otherwise land after the reset and undo it.
      clearTimeout(timer.current);
      lastReported.current = value;
      setText(value);
    }
  }, [value]);

  useEffect(() => () => clearTimeout(timer.current), []);

  const report = (next: string) => {
    clearTimeout(timer.current);
    const send = () => {
      lastReported.current = next;
      onChange(next);
    };
    if (debounceMs > 0 && next !== '') timer.current = setTimeout(send, debounceMs);
    else send();
  };

  const handleChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    setText(event.target.value);
    report(event.target.value);
  };

  const handleClear = () => {
    setText('');
    report('');
  };

  return (
    <div className={cx('Assets-search', className)}>
      <GeneralSearch
        size={18}
        aria-hidden
      />
      <input
        type="text"
        value={text}
        placeholder="Search"
        onChange={handleChange}
        onKeyDown={event => event.key === 'Escape' && handleClear()}
        aria-label={label}
      />
      {text && (
        <button
          className="Assets-search-clear"
          onClick={handleClear}
          aria-label="Clear search"
        >
          <ClearIcon />
        </button>
      )}
    </div>
  );
}
