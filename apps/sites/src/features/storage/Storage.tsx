import { useState } from "react";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router";
import { useQuery } from "@tanstack/react-query";
import { Button, InputWebCreatorTools } from "@dcl/one-ui";

import type { AuthIdentity } from "@/data/lib/auth/types";
import { directoryQuery, locationFor, parcel, scenesQuery, world, type Scope, type Source } from "@/data/lib/storage/client";
import { loginPath } from "@/features/auth/login/redirect";
import { Records } from "./Records";
import { Pager } from "./Pager";
import styles from "./Storage.module.css";

function Directory({ id, name, scope }: { id: AuthIdentity; name?: string; scope: Scope }) {
  const [source, setSource] = useState<Source>("Worlds");
  const [offset, setOffset] = useState(0);
  const navigate = useNavigate();
  const [invalid, setInvalid] = useState(false);
  const directory = useQuery({ ...directoryQuery(id, source, offset), enabled: !name });
  const scenes = useQuery({ ...scenesQuery(name ?? "", offset), enabled: !!name });
  const result = name ? scenes : directory;
  return <>
    <h2>{name ? "Select a scene in " + name : "Choose a location"}</h2>
    <form className={styles.bar} onSubmit={event => {
      event.preventDefault();
      const input = String(new FormData(event.currentTarget).get("location")).trim().toLowerCase();
      if (parcel.test(input)) navigate(locationFor({ realmName: name || "main", parcel: input, scope }));
      else if (!name && world.test(input)) navigate("/storage/" + scope + "?realm=" + encodeURIComponent(input));
      else setInvalid(true);
    }}>
      <InputWebCreatorTools name="location" required label={name ? "Scene coordinates" : "World name or LAND coordinates"}
        placeholder={name ? "0,0" : "myworld.dcl.eth or 10,-25"} onChange={() => setInvalid(false)}
        error={invalid ? (name ? "Enter coordinates like 0,0." : "Enter a .eth world or coordinates like 0,0.") : undefined} />
      <Button type="submit">Open</Button>
    </form>
    {!name && <div className={styles.bar}>{(["Worlds", "My scenes", "LAND", "Shared"] as const).map(item =>
      <Button key={item} aria-pressed={source === item} size="sm" variant={source === item ? "primary" : "outline"}
        onClick={() => { setOffset(0); setSource(item); }}>{item}</Button>)}</div>}
    {!name && source === "LAND" && <p>Owned and managed parcels, including estates. Only deployed scenes have storage.</p>}
    {result.isPending && <p role="status">Loading locations…</p>}
    {result.isError && <p role="alert">Could not load locations. <Button size="sm" onClick={() => void result.refetch()}>Retry</Button></p>}
    {result.data && <>
      {!result.data.rows.length && <p>No locations listed here. You can also open a deployment directly above.</p>}
      <div className={styles.grid}>{result.data.rows.map(({ title, position, realm }) =>
        <Link className={styles.card} key={realm + ":" + position}
          to={"/storage/" + scope + "?" + new URLSearchParams({ realm, ...(position ? { position } : {}) })}>
          <strong>{title}</strong><span>{realm === "main" ? "Genesis City" : realm}{position && " · " + position}</span>
        </Link>)}</div>
      <Pager offset={offset} total={result.data.total} change={setOffset} />
    </>}
  </>;
}

export function Storage({ identity }: { identity: AuthIdentity | null }) {
  const [params] = useSearchParams();
  const { pathname, search } = useLocation();
  const [, , section, player] = pathname.split("/");
  const scope = section === "players" || section === "env" ? section : "scene";
  const realmName = (params.get("realm") ?? "main").toLowerCase();
  const position = params.get("position");
  const invalid = (realmName !== "main" && !world.test(realmName)) || (position !== null && !parcel.test(position));
  return <main className={styles.page}>
    <div className={styles.frame}>
      <div className={styles.bar}>
        <h1>Scene Storage</h1>
        {(position || realmName !== "main" || invalid) && <Link to="/storage/select">Change location</Link>}
      </div>
      {!identity ? <a href={loginPath(pathname + search)}>Sign in to manage your storage</a> :
        invalid ? <p role="alert">Invalid scene location. Choose a .eth world or LAND coordinates.</p> :
        !position ? <Directory id={identity} name={realmName === "main" ? undefined : realmName} scope={scope} /> :
        <Records id={identity} selection={{ realmName, parcel: position, scope, player: player || undefined }} />}
    </div>
  </main>;
}
