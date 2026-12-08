import type { Props as Option } from '../Option/types';

export type ActiveSource = 'keyboard' | 'pointer';

export type SearchInputProps = Omit<React.InputHTMLAttributes<HTMLInputElement>, 'size' | 'type'>;

export interface Props {
  options: Option[];
  empty?: string;
  multiple?: boolean;
  searchable?: boolean;
  selectedValue?: Option | Option[];
  minWidth?: number;
  isField?: boolean;
  className?: string;
  style?: React.CSSProperties;
  scope?: string;
  id: string;
  activeIndex: number;
  activeSource: ActiveSource;
  search: string;
  onSearchChange: (search: string) => void;
  searchInputProps: SearchInputProps;
  onActiveChange: (index: number) => void;
  onChange?: (e: React.ChangeEvent<HTMLSelectElement>) => void;
}
