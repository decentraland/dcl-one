import { useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Alert, Button, Checkbox, InputWebCreatorTools, Modal, Pager, TabsBar, type TabsBarLinkProps, WebTextarea } from "@dcl/one-ui";

import type { AuthIdentity } from "@/data/lib/auth/types";
import {
  address, entriesQuery, exportData, limit, locationFor, removeKeys, save, storageKey, usageQuery,
  type Entry, type Selection,
} from "@/data/lib/storage/client";
import styles from "./Storage.module.css";

const labels = { scene: "Scene", players: "Players", env: "Environment" } as const;

function RouteLink({ href, ...props }: TabsBarLinkProps) {
  return <Link to={href} {...props} />;
}

type Confirmation = { action: "Delete" | "Save"; description: string; run: () => Promise<void> };

export function Records({ id, selection }: { id: AuthIdentity; selection: Selection }) {
  const { realmName, parcel, scope, player } = selection;
  const secret = scope === "env";
  const players = scope === "players" && !player;
  const location = (realmName === "main" ? "Genesis City" : realmName) + " · " + parcel;
  const navigate = useNavigate();
  const client = useQueryClient();
  const [offset, setOffset] = useState(0);
  const [checked, setChecked] = useState<string[]>([]);
  const [editor, setEditor] = useState<Entry | null>(null);
  const [notice, setNotice] = useState("");
  const [warning, setWarning] = useState("");
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const [invalid, setInvalid] = useState(false);
  const page = useQuery(entriesQuery(id, selection, offset));
  const quota = useQuery(usageQuery(id, selection));
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);
  const action = useMutation({
    gcTime: 0, retry: false,
    mutationFn: async (run: () => Promise<void>) => run(),
    onSettled: () => client.invalidateQueries({ queryKey: storageKey(id) }),
  });
  function perform(run: () => Promise<void>) {
    setNotice("");
    setWarning("");
    action.mutate(run, { onSuccess: () => action.reset() });
  }
  const busy = action.isPending;
  const rows = page.data?.rows ?? [];
  const total = page.data?.total ?? 0;
  const subject = player ? "player " + player : labels[scope];
  return <>
    <h2>{location}</h2>
    <TabsBar mode="navigation" page="create" label="Storage sections" activeId={scope} LinkComponent={RouteLink}
      items={Object.entries(labels).map(([tab, label]) => ({
        id: tab, label, href: locationFor({ realmName, parcel, scope: tab as Selection["scope"] }),
      }))} />
    {confirmation && <Modal title={confirmation.action === "Delete" ? "Delete selected keys?" : "Save value?"}
      description={confirmation.description} onClose={() => setConfirmation(null)} initialFocusRef={cancel}
      actions={<>
        <Button ref={cancel} variant="inverse" onClick={() => setConfirmation(null)}>Cancel</Button>
        <Button tone={confirmation.action === "Delete" ? "danger" : undefined} onClick={() => {
          setConfirmation(null);
          perform(confirmation.run);
        }}>Confirm {confirmation.action.toLowerCase()}</Button>
      </>} />}
    {player && <p><Link to={locationFor({ realmName, parcel, scope })}>All players</Link> / {player}</p>}
    {secret && <p>Only variable names are visible. Saving a value replaces the secret.</p>}
    {quota.data && <p>{quota.data.usedBytes.toLocaleString()} of {quota.data.maxTotalSizeBytes.toLocaleString()} bytes used</p>}
    {players && <form className={styles.bar} onSubmit={event => {
      event.preventDefault();
      const wallet = String(new FormData(event.currentTarget).get("wallet")).trim();
      if (address.test(wallet)) navigate(locationFor({ ...selection, player: wallet }));
      else setInvalid(true);
    }}>
      <InputWebCreatorTools label="Player address" name="wallet" required placeholder="0x…" error={invalid ? "Enter a valid wallet address." : undefined} />
      <Button type="submit">Open player</Button>
    </form>}
    {page.isPending && <p role="status">Loading storage…</p>}
    {page.isError && <Alert tone="error">{page.error.message} <Button onClick={() => void page.refetch()}>Retry</Button></Alert>}
    {page.isSuccess && !players && <div className={styles.bar}>
      <Button size="sm" disabled={busy} onClick={() => { action.reset(); setNotice(""); setWarning(""); setEditor({ key: "" }); }}>
        {secret ? "Set variable" : "Set key"}
      </Button>
      {!!checked.length && <Button size="sm" tone="danger" disabled={busy} onClick={() => setConfirmation({
        action: "Delete",
        description: `Delete ${checked.length} selected keys from ${subject} at ${location}? This cannot be undone.`,
        run: async () => {
          const task = new AbortController();
          controller.current = task;
          const { failed, reason } = await removeKeys(id, selection, checked, task.signal);
          setChecked(failed);
          setEditor(null);
          const deleted = checked.length - failed.length;
          setNotice(`Deleted ${deleted} key${deleted === 1 ? "" : "s"}.`);
          if (failed.length) setWarning(`${reason} Could not delete: ${failed.join(", ")}`);
          if (offset && offset >= total - deleted) setOffset(offset - limit);
        },
      })}>Delete selected ({checked.length})</Button>}
    </div>}
    {editor && <form key={editor.key} className={styles.panel} onSubmit={event => {
      event.preventDefault();
      const data = new FormData(event.currentTarget);
      const key = String(data.get("key"));
      const value = String(data.get("value"));
      setConfirmation({
        action: "Save",
        description: `Save “${key}” in ${subject} at ${location}? Any existing value will be replaced.`,
        run: async () => {
          await save(id, selection, key, value);
          setEditor(null);
          setNotice("Saved " + key + ".");
        },
      });
    }}>
      <InputWebCreatorTools label="Key" name="key" defaultValue={editor.key} readOnly={!!editor.key} required autoComplete="off" />
      {secret ? <InputWebCreatorTools type="password" autoComplete="new-password" name="value" label="New secret" required /> :
        <WebTextarea id="storage-json" label="JSON value" rows={8} name="value" spellCheck={false} required defaultValue={JSON.stringify(editor.value, null, 2) ?? ""} />}
      <div className={styles.bar}>
        <Button size="sm" type="submit" disabled={busy}>Save</Button>
        <Button size="sm" type="button" variant="outline" disabled={busy} onClick={() => { setEditor(null); action.reset(); }}>Cancel</Button>
      </div>
    </form>}
    {notice && <Alert tone={warning ? "warning" : "success"}>{notice}</Alert>}
    {warning && <Alert tone="error">{warning}</Alert>}
    {action.isError && <Alert tone="error">{action.error.message}</Alert>}
    {page.isSuccess && <>
      <div className={styles.panel}>
        <strong>{total} {players ? "player" : "key"}{total === 1 ? "" : "s"}</strong>
        {!rows.length && <Alert tone="info">No records on this page.</Alert>}
        {rows.map(row => players ?
          <Link key={row.key} to={locationFor({ ...selection, player: row.key })}>{row.key}</Link> :
          <div className={styles.row} key={row.key}>
            <Checkbox aria-label={"Select " + row.key} disabled={busy} checked={checked.includes(row.key)}
              onCheckedChange={on => setChecked(list => on ? [...list, row.key] : list.filter(k => k !== row.key))} />
            <div><strong>{row.key}</strong>{!secret && <pre>{JSON.stringify(row.value)}</pre>}</div>
            <Button size="sm" variant="outline" disabled={busy} onClick={() => { action.reset(); setNotice(""); setWarning(""); setEditor(row); }}>
              {secret ? "Replace" : "Edit"}
            </Button>
          </div>)}
      </div>
      <Pager variant="catalogue" label="Storage pages" page={offset / limit} count={Math.ceil(total / limit)}
        onChange={next => { if (!busy) { setChecked([]); setEditor(null); setOffset(next * limit); } }} />
      {!secret && <div className={styles.bar}>
        <span>Export all scene and player data</span>
        <div className={styles.bar}>{(["json", "csv"] as const).map(format => <Button key={format} variant="outline" size="sm" disabled={busy}
          onClick={() => {
            const task = new AbortController();
            controller.current = task;
            perform(() => exportData(id, selection, format, task.signal));
          }}>{format.toUpperCase()}</Button>)}</div>
      </div>}
    </>}
  </>;
}
