// from: shop@053885fd:app/src/components/RangePicker/RangePicker.tsx
// The store dashboard's period: ready-made ranges beside a two-month calendar whose first column has month and year
// selects (stepping a month at a time to 2022 took over a hundred clicks). Nothing changes until Apply.

import { useCallback, useEffect, useRef, useState } from "react";
import DatePicker, { type ReactDatePickerCustomHeaderProps } from "react-datepicker";
import "react-datepicker/dist/react-datepicker.css";

import { t } from "@shop/discovery/intl";
import styles from "./StoreRangePicker.module.css";

const WIDE = "(min-width: 721px)";
/** Before the first sale any store can have, so a stray click decades back cannot ask for thousands of points. */
const EARLIEST = new Date(2020, 0, 1).getTime();
const LOCALE = "en-US";

function useWide(): boolean {
  const [wide, setWide] = useState(() => typeof window !== "undefined" && !!window.matchMedia?.(WIDE).matches);
  useEffect(() => {
    const list = window.matchMedia?.(WIDE);
    if (!list) return;
    const onChange = () => setWide(list.matches);
    list.addEventListener("change", onChange);
    return () => list.removeEventListener("change", onChange);
  }, []);
  return wide;
}

/** With two months shown, the one holding the range goes on the right, so the month before it is the left one. */
function openOn(date: Date, twoMonths: boolean): Date {
  return twoMonths ? new Date(date.getFullYear(), date.getMonth() - 1, 1) : date;
}

const monthIndex = (date: Date) => date.getFullYear() * 12 + date.getMonth();

/**
 * A month's header with month and year selects on the first column and arrows on the outer ones. The selects read
 * the column's own `monthDate`, and a pick moves the calendar by the difference, which keeps whichever column the
 * library anchors on.
 */
function MonthYearHeader({
  monthDate,
  date,
  customHeaderCount,
  monthsShown,
  min,
  max,
  changeMonth,
  changeYear,
  decreaseMonth,
  increaseMonth,
  prevMonthButtonDisabled,
  nextMonthButtonDisabled,
}: ReactDatePickerCustomHeaderProps & { monthsShown: number; min: Date; max: Date }) {
  const first = customHeaderCount === 0;
  const last = customHeaderCount === monthsShown - 1;
  const go = (year: number, month: number) => {
    const target = monthIndex(date) + (year * 12 + month - monthIndex(monthDate));
    changeYear(Math.floor(target / 12));
    changeMonth(target % 12);
  };
  const monthName = new Intl.DateTimeFormat(LOCALE, { month: "long" });
  const title = new Intl.DateTimeFormat(LOCALE, { month: "long", year: "numeric" });
  const year = monthDate.getFullYear();
  const years = Array.from({ length: max.getFullYear() - min.getFullYear() + 1 }, (_, i) => min.getFullYear() + i);
  // A month counts when any of its days can be picked, so the first and last months of the range stay on offer.
  const outOfRange = (y: number, m: number) => y * 12 + m < monthIndex(min) || y * 12 + m > monthIndex(max);
  return (
    <>
      {first && !prevMonthButtonDisabled ? (
        <button type="button" className="react-datepicker__navigation react-datepicker__navigation--previous" aria-label={t("myStore.rangePrevMonth")} onClick={decreaseMonth}>
          <span className="react-datepicker__navigation-icon react-datepicker__navigation-icon--previous" />
        </button>
      ) : null}
      {first ? (
        <div className={styles.headerRow}>
          <select aria-label={t("myStore.rangeMonth")} value={monthDate.getMonth()} onChange={(event) => go(year, Number(event.target.value))} data-testid="range-month">
            {Array.from({ length: 12 }, (_, m) => (
              <option key={m} value={m} disabled={outOfRange(year, m)}>
                {monthName.format(new Date(2000, m, 1))}
              </option>
            ))}
          </select>
          <select
            aria-label={t("myStore.rangeYear")}
            value={year}
            onChange={(event) => {
              const next = Number(event.target.value);
              // Keeps the month, unless that month of the new year is out of range: then the nearest one in it.
              const month = Math.min(Math.max(monthDate.getMonth(), next === min.getFullYear() ? min.getMonth() : 0), next === max.getFullYear() ? max.getMonth() : 11);
              go(next, month);
            }}
            data-testid="range-year"
          >
            {years.map((y) => (
              <option key={y} value={y}>
                {y}
              </option>
            ))}
          </select>
        </div>
      ) : (
        <div className={`${styles.headerRow} react-datepicker__current-month`}>{title.format(monthDate)}</div>
      )}
      {last && !nextMonthButtonDisabled ? (
        <button type="button" className="react-datepicker__navigation react-datepicker__navigation--next" aria-label={t("myStore.rangeNextMonth")} onClick={increaseMonth}>
          <span className="react-datepicker__navigation-icon react-datepicker__navigation-icon--next" />
        </button>
      ) : null}
    </>
  );
}

export type RangePreset = { key: string; label: string; active: boolean; onPick: () => void };

export default function StoreRangePicker({
  from,
  to,
  max,
  presets,
  onApply,
  onClose,
}: {
  from: number;
  to: number;
  /** The last day that can be picked; the year list ends there. */
  max: number;
  /** Ready-made ranges listed beside the calendar; picking one applies it straight away. */
  presets: RangePreset[];
  onApply: (from: number, to: number) => void;
  onClose: () => void;
}) {
  const [start, setStart] = useState<Date | null>(new Date(from));
  const [end, setEnd] = useState<Date | null>(new Date(to));
  const ref = useRef<HTMLDivElement>(null);
  const twoMonths = useWide();
  const close = useCallback(() => onClose(), [onClose]);

  useEffect(() => {
    function onPointer(event: PointerEvent) {
      const target = event.target as Node;
      if (ref.current?.contains(target)) return;
      // The trigger closes the picker from its own click; closing here too would let that click reopen it.
      if ((target as Element).closest?.("[data-range-trigger]")) return;
      close();
    }
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape") close();
      if (event.key !== "Tab" || !ref.current) return;
      // Keeps Tab inside the dialog while it is open, wrapping at either end.
      const focusable = [...ref.current.querySelectorAll<HTMLElement>('button:not([disabled]), select:not([disabled]), [tabindex="0"]')];
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (!first || !last) return;
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    }
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [close]);

  // Focus goes in on open, on the preset in force, and back to the trigger on the way out.
  useEffect(() => {
    const panel = ref.current;
    const preset = panel?.querySelector<HTMLElement>('[data-preset][aria-pressed="true"]');
    (preset ?? panel)?.focus();
    return () => {
      const active = document.activeElement;
      if (active && active !== document.body && !panel?.contains(active)) return;
      document.querySelector<HTMLElement>("[data-range-trigger]")?.focus();
    };
  }, []);

  const day = new Intl.DateTimeFormat(LOCALE, { month: "short", day: "numeric", year: "numeric" });
  const summary = start ? (end ? `${day.format(start)} – ${day.format(end)}` : t("myStore.rangePickEnd", { from: day.format(start) })) : t("myStore.rangePickStart");

  return (
    <div ref={ref} className={styles.root} role="dialog" aria-modal="true" aria-label={t("myStore.period")} tabIndex={-1} data-testid="store-range-picker">
      <div className={styles.body}>
        <div className={styles.presets} role="group" aria-label={t("myStore.periodPresets")}>
          {presets.map((preset) => (
            <button key={preset.key} type="button" className={styles.preset} aria-pressed={preset.active} data-preset="" onClick={preset.onPick} data-testid={`store-period-${preset.key}`}>
              {preset.label}
            </button>
          ))}
        </div>
        <DatePicker
          inline
          selectsRange
          startDate={start}
          endDate={end}
          onChange={([nextStart, nextEnd]) => {
            setStart(nextStart);
            setEnd(nextEnd);
          }}
          maxDate={new Date(max)}
          minDate={new Date(EARLIEST)}
          monthsShown={twoMonths ? 2 : 1}
          openToDate={openOn(end ?? start ?? new Date(max), twoMonths)}
          calendarStartDay={1}
          renderCustomHeader={(header) => <MonthYearHeader {...header} monthsShown={twoMonths ? 2 : 1} min={new Date(EARLIEST)} max={new Date(max)} />}
        />
      </div>
      <div className={styles.foot}>
        <span data-testid="store-range-summary">{summary}</span>
        <div className={styles.actions}>
          <button type="button" className={styles.btn} onClick={close}>
            {t("myStore.rangeCancel")}
          </button>
          <button type="button" className={styles.btn} data-variant="primary" disabled={!start || !end} onClick={() => start && end && onApply(start.getTime(), end.getTime())} data-testid="store-range-apply">
            {t("myStore.rangeApply")}
          </button>
        </div>
      </div>
    </div>
  );
}
