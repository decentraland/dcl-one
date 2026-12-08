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
        // A new range or a new today opens the calendar on it, not on the last draft.
        key={`${today}:${range?.start ?? ""}:${range?.end ?? ""}`}
        triggerLabel={label}
        // With no range the calendar opens on today: the whole year would open it a year ahead.
        value={range ?? { start: today, end: today }}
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
        }}
        onApply={(next) => onChange(next.start === full.start && next.end === full.end ? null : next)}
        onCancel={() => {}}
      />
    </div>
  );
}
