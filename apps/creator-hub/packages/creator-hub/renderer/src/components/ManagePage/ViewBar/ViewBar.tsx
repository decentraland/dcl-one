import type { TranslationPath } from '/@/modules/store/translation/types';
import { FilterBy, type ManageTab, SortBy } from '/shared/types/manage';

import { SearchField, SelectField } from '../../FiltersBar';
import { Bar } from './Bar';
import { ManageTabs } from './ManageTabs';

export { SearchField, SelectField };

const ALL = 'all';

type ViewValue = FilterBy | typeof ALL;

const VIEW_OPTIONS: Array<{ value: ViewValue; label: TranslationPath }> = [
  { value: ALL, label: 'manage.filters.all' },
  { value: FilterBy.PUBLISHED, label: 'manage.filters.published' },
  { value: FilterBy.UNPUBLISHED, label: 'manage.filters.unpublished' },
];

export const SORT_OPTIONS: Array<{ value: SortBy; label: TranslationPath }> = [
  { value: SortBy.LATEST, label: 'manage.sort.latest' },
  { value: SortBy.NAME, label: 'manage.sort.name' },
];

type Props = {
  labelledBy: string;
  tab: ManageTab;
  view: FilterBy | undefined;
  sortBy: SortBy;
  searchQuery: string;
  onTabChange: (tab: ManageTab) => void;
  onViewChange: (view: FilterBy | undefined) => void;
  onSortChange: (sortBy: SortBy) => void;
  onSearch: (query: string) => void;
};

/** The Manage filter row: WORLDS | LANDS switch, View, Sort by and Search. */
export function ManageViewBar(props: Props) {
  return (
    <Bar>
      <ManageTabs
        value={props.tab}
        onChange={props.onTabChange}
        labelledBy={props.labelledBy}
      />
      <>
        <SelectField
          label="manage.view"
          value={props.view ?? ALL}
          options={VIEW_OPTIONS}
          onChange={value => props.onViewChange(value === ALL ? undefined : value)}
        />
        <SelectField
          label="manage.sort_by"
          value={props.sortBy}
          options={SORT_OPTIONS}
          onChange={props.onSortChange}
        />
        <SearchField
          defaultValue={props.searchQuery}
          onSearch={props.onSearch}
        />
      </>
    </Bar>
  );
}
