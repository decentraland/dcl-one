import React, { useCallback, useMemo, useRef } from 'react';
import { IoAlertCircleOutline as AlertIcon } from 'react-icons/io5';
import { t } from '../../../../lib/i18n';
import { cx } from '../../../../lib/utils/cx';
import { InfoTooltip } from '../../InfoTooltip';
import { Menu, MenuItem } from '../../Menu';
import { SearchField } from '../../SearchField';
import type { Props as TooltipProps } from '../../InfoTooltip/types';
import { Option } from '../Option';
import type { Props as OptionProp } from '../Option/types';
import {
  isMultipleOptionSelected,
  isNavigable,
  isOptionSelected,
  matchesSearch,
  optionId,
} from '../utils';
import type { Props } from './types';
import './OptionList.css';

const isTooltipText = (tooltip: string | TooltipProps | undefined | null): tooltip is string => {
  return (
    tooltip !== undefined &&
    tooltip !== null &&
    (typeof tooltip === 'string' || tooltip instanceof String)
  );
};

const OptionList = React.forwardRef<HTMLDivElement, Props>((props, ref) => {
  const {
    empty,
    minWidth,
    multiple,
    options,
    searchable,
    selectedValue,
    isField,
    className,
    style,
    scope,
    id,
    'aria-label': ariaLabel,
    activeIndex,
    activeSource,
    search,
    onSearchChange,
    searchInputProps,
    onActiveChange,
    onChange,
  } = props;

  const filteredOptions = useMemo(
    () =>
      options.flatMap((option, index) =>
        matchesSearch(option, search) ? [{ option, index }] : [],
      ),
    [options, search],
  );

  const isSelected = useCallback(
    (option: OptionProp) => {
      return multiple
        ? isMultipleOptionSelected(
            (selectedValue as OptionProp[]).map($ => $.value),
            option.value,
          )
        : isOptionSelected((selectedValue as OptionProp)?.value, option.value);
    },
    [selectedValue, multiple],
  );

  const handleSearchClick = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    // Avoid close the dropdown when clicking on the search input
    e.preventDefault();
    e.stopPropagation();
  }, []);

  const handleSelectOption = useCallback(
    (e: any, option: OptionProp) => {
      if (option.value !== undefined) {
        const formatSelectedValue =
          multiple && (selectedValue as OptionProp[]).length > 0
            ? (selectedValue as OptionProp[]).map(({ value }) => (value ?? '').toString())
            : [];
        const optionValue = multiple
          ? formatSelectedValue.includes(option.value.toString())
            ? formatSelectedValue
            : [...formatSelectedValue, option.value.toString()]
          : option.value.toString();
        onChange &&
          onChange({
            ...e,
            target: {
              ...e?.target,
              value: optionValue,
            },
          });
      }
    },
    [selectedValue, multiple, onChange],
  );

  // The browser also sends hover events when typing or scrolling moves the rows under a pointer at
  // rest. Those must not take the current row from the keyboard, so only a new position counts.
  const pointerPosition = useRef<{ x: number; y: number } | null>(null);
  const hasPointerMoved = useCallback((e: React.MouseEvent) => {
    const last = pointerPosition.current;
    pointerPosition.current = { x: e.clientX, y: e.clientY };
    return !last || last.x !== e.clientX || last.y !== e.clientY;
  }, []);

  const handleMouseLeave = useCallback(
    (e: React.MouseEvent) => {
      if (hasPointerMoved(e)) onActiveChange(-1);
    },
    [hasPointerMoved, onActiveChange],
  );

  const renderEmptyMessage = useCallback(() => {
    if (options.length > 0 && filteredOptions.length === 0) {
      return t('There are no results for this search.');
    }

    if (options.length === 0) {
      return empty || t('No options available.');
    }
  }, [empty, options, filteredOptions]);

  const renderMenuTrailing = (option: OptionProp) => {
    if (option.error) return <AlertIcon className="OptionListMenuError" />;
    if (option.secondaryText) {
      return <span className="OptionListMenuSecondary">{option.secondaryText}</span>;
    }
    return option.rightIcon;
  };

  const renderOption = useCallback(
    (index: number, optionProps: OptionProp) => {
      const onHover = isNavigable(optionProps)
        ? (e: React.MouseEvent) => {
            if (hasPointerMoved(e)) onActiveChange(index);
          }
        : undefined;
      const onClick = optionProps.onClick ?? handleSelectOption;
      if (searchable) {
        if (optionProps.header) {
          return (
            <MenuItem
              key={index}
              type="section-title"
              label={optionProps.header}
            />
          );
        }
        const selected = !!isSelected(optionProps);
        return (
          <MenuItem
            key={index}
            id={optionId(id, index)}
            role="option"
            aria-selected={selected}
            className={optionProps.className}
            label={optionProps.label ?? optionProps.value}
            icon={optionProps.leftIcon}
            checked={isField ? selected : undefined}
            trailing={renderMenuTrailing(optionProps)}
            active={index === activeIndex}
            disabled={optionProps.disabled}
            onMouseEnter={onHover}
            onMouseMove={onHover}
            onClick={e => onClick(e, optionProps)}
          />
        );
      }
      return (
        <Option
          key={index}
          {...optionProps}
          id={optionId(id, index)}
          active={index === activeIndex}
          onMouseEnter={onHover}
          onMouseMove={onHover}
          onClick={onClick}
          selected={isSelected(optionProps)}
          isField={isField}
          minWidth={minWidth}
        />
      );
    },
    [
      id,
      activeIndex,
      minWidth,
      isField,
      searchable,
      isSelected,
      handleSelectOption,
      onActiveChange,
      hasPointerMoved,
    ],
  );

  const renderOptions = () =>
    filteredOptions.map(({ option, index }) =>
      option.tooltip ? (
        <InfoTooltip
          key={index}
          trigger={renderOption(index, option)}
          position="left center"
          {...(isTooltipText(option.tooltip) ? { text: option.tooltip } : option.tooltip)}
        />
      ) : (
        renderOption(index, option)
      ),
    );

  if (searchable) {
    return (
      <Menu
        ref={ref}
        className={cx('OptionListMenu', className)}
        style={style}
        data-dropdown-scope={scope}
        data-active-source={activeSource}
        onMouseMove={hasPointerMoved}
        onMouseLeave={handleMouseLeave}
        header={
          options.length > 0 ? (
            <SearchField
              value={search}
              onChange={onSearchChange}
              onClick={handleSearchClick}
              autoFocus
              inputProps={searchInputProps}
            />
          ) : null
        }
        itemsProps={{
          id,
          role: 'listbox',
          'aria-label': ariaLabel,
          'aria-multiselectable': multiple || undefined,
        }}
      >
        {filteredOptions.length > 0 ? (
          renderOptions()
        ) : (
          <MenuItem
            label={renderEmptyMessage()}
            disabled
          />
        )}
      </Menu>
    );
  }

  return (
    <div
      ref={ref}
      id={id}
      role="listbox"
      aria-label={ariaLabel}
      aria-multiselectable={multiple || undefined}
      className={cx('OptionList', className)}
      style={style}
      data-dropdown-scope={scope}
      data-active-source={activeSource}
      onMouseMove={hasPointerMoved}
      onMouseLeave={handleMouseLeave}
    >
      {filteredOptions.length > 0 ? (
        renderOptions()
      ) : (
        <Option
          className="OptionListEmpty"
          label={renderEmptyMessage()}
          disabled
        />
      )}
    </div>
  );
});

export default React.memo(OptionList);
