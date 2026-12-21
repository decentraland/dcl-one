import { Button } from "@dcl/one-ui";
import { limit } from "@/data/lib/storage/client";
import styles from "./Storage.module.css";

export function Pager({ offset, total, change }: { offset: number; total: number; change: (offset: number) => void }) {
  if (!offset && total <= limit) return null;
  return <div className={styles.bar}>
    <Button size="sm" variant="outline" disabled={!offset} onClick={() => change(offset - limit)}>Previous</Button>
    <span>Page {1 + offset / limit} of {Math.max(1, Math.ceil(total / limit))}</span>
    <Button size="sm" variant="outline" disabled={offset + limit >= total} onClick={() => change(offset + limit)}>Next</Button>
  </div>;
}
