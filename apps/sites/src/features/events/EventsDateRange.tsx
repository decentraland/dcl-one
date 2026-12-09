import { DateRangeDropdown, useEventsCopy, type DateRangePreset } from "@dcl/one-ui";

import { addDays, fullRange, type DateRange } from "./date-range";

type EventsDateRangeProps = {
  /** The viewer's today, YYYY-MM-DD. */
  today: string;
  /** The range the URL names, already fitted to the days the page offers; null for none. */
  range: DateRange | null;
  /** Null clears the range. */
  onChange: (range: DateRange | null) => void;
};

/** The All Events date range: a dropdown whose presets look ahead, with "Any date" clearing the range. */
export function EventsDateRange({ today, range, onChange }: EventsDateRangeProps) {
  const { locale, text } = useEventsCopy();
  const full = fullRange(today);
  const presets: DateRangePreset[] = [
    { id: "any", label: text("Any date"), range: full },
    { id: "today", label: text("Today"), range: { start: today, end: today } },
    { id: "next-7", label: text("Next 7 days"), range: { start: today, end: addDays(today, 6) } },
    { id: "next-30", label: text("Next 30 days"), range: { start: today, end: addDays(today, 29) } },
  ];
  // The picker formats in UTC, so a date-only value names the same day in every zone.
  const format = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeZone: "UTC" });
  const label = range
    ? format.formatRange(new Date(`${range.start}T00:00:00Z`), new Date(`${range.end}T00:00:00Z`))
    : text("Any date");
  return (
    <div role="group" aria-label={text("Event dates")}>
      <DateRangeDropdown
        triggerLabel={label}
        // No range is every day the page offers, so "Any date" is the choice shown and Apply keeps it.
        value={range ?? full}
        // The whole year ends a year ahead: the calendar opens on the range's first day, today with none.
        openOn={range?.start ?? today}
        min={full.start}
        max={full.end}
        presets={presets}
        locale={locale}
        labels={{
          previousMonth: text("Previous month"),
          nextMonth: text("Next month"),
          custom: text("Custom"),
          apply: text("Apply"),
          cancel: text("Cancel"),
          keyboardHint: text(
            "Arrow keys move between days, Home and End to the start and end of the week, Page Up and Page Down between months.",
          ),
        }}
        onApply={(next) => onChange(next.start === full.start && next.end === full.end ? null : next)}
        onCancel={() => {}}
      />
    </div>
  );
}
