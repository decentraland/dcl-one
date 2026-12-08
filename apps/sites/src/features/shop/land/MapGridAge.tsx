import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { GeneralHistory } from "@dcl/one-ui";
import { fetchMapGridAge, MAP_GRID_AGE_POLL_MS, mapGridAgeLabel } from "@explorer-core/features/map/gridAge";
import { serviceHref } from "@web-core/catalyst/client";
import { EnsureQueryClient } from "../market/components/kit";
import styles from "./MapGridAge.module.css";

function useClock(ms: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(timer);
  }, [ms]);
  return now;
}

export default function MapGridAge() {
  return (
    <EnsureQueryClient>
      <GridAge />
    </EnsureQueryClient>
  );
}

const READ_TIMEOUT_MS = MAP_GRID_AGE_POLL_MS - 5_000;

async function readWithin(base: string, signal: AbortSignal) {
  const controller = new AbortController();
  const stop = () => controller.abort();
  const timer = setTimeout(stop, READ_TIMEOUT_MS);
  signal.addEventListener("abort", stop, { once: true });
  try {
    return await fetchMapGridAge(base, controller.signal);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
  }
}

function GridAge() {
  const base = serviceHref("map");
  const { data } = useQuery({
    queryKey: ["map", "gridAge", base],
    queryFn: ({ signal }) => readWithin(base, signal),
    refetchInterval: MAP_GRID_AGE_POLL_MS,
    retry: false,
  });
  const now = useClock(MAP_GRID_AGE_POLL_MS);
  const age = data == null ? null : mapGridAgeLabel(data.checkedAt, now + data.skew);
  if (age == null) return null;
  return (
    <span className={styles.root}>
      <GeneralHistory className={styles.icon} size={14} focusable="false" aria-hidden="true" />
      {age}
    </span>
  );
}
