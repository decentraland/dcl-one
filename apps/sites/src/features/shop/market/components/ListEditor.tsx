// from: marketplace@f3956826:webapp/src/components/Modals/CreateOrEditListModal, webapp/src/modules/favorites/sagas.ts
//       (CREATE_LIST, UPDATE_LIST, DELETE_LIST_START/REQUEST); catalyrst-v2 ui3/src/marketplace/pages/MkListsPage.tsx
// Copyright 2020 Metaverse Holdings Ltd. (marketplace), Apache-2.0.
// Create or edit a list: name, description, and whether it is private (only you) or shared (anyone with
// the link). Deleting asks first. Limits are the Marketplace's.

import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import { ShopDeleteListDialog, ShopListEditorDialog, type ShopListDraft, type ShopListFieldsProps } from "@dcl/one-ui";
import { sitesShopClient as shopClient } from "@/data/lib/auth/shop-client";
import { createList, deleteList, LIST_DESCRIPTION_MAX, LIST_NAME_MAX, updateList, validateListDraft, type FavoriteList } from "@shop/market/lib/favorites";
import { useWrite, writeFailureText } from "./kit";
import { reportListSaved } from "../lib/funnelEvents";

const PROBLEM_TEXT = {
  nameRequired: "Give the list a name.",
  nameTooLong: `Names are at most ${LIST_NAME_MAX} characters.`,
  descriptionTooLong: `Descriptions are at most ${LIST_DESCRIPTION_MAX} characters.`,
} as const;

/** A list's draft and its fields: its problems show once the reader has tried to save it. */
export function useListDraft(list?: FavoriteList) {
  const initial = (): ShopListDraft => ({ name: list?.name ?? "", description: list?.description ?? "", isPrivate: list?.isPrivate ?? true });
  const [draft, setDraft] = useState<ShopListDraft>(initial);
  const [touched, setTouched] = useState(false);
  const problem = validateListDraft(draft);
  const fields: ShopListFieldsProps = {
    draft,
    onChange: setDraft,
    nameMax: LIST_NAME_MAX,
    descriptionMax: LIST_DESCRIPTION_MAX,
    nameError: touched && problem && problem !== "descriptionTooLong" ? PROBLEM_TEXT[problem] : undefined,
    descriptionError: touched && problem === "descriptionTooLong" ? PROBLEM_TEXT.descriptionTooLong : undefined,
  };
  /** Whether the draft can be saved; if not, its problems now show. */
  const ready = () => {
    setTouched(true);
    return !problem;
  };
  /** Back to the list's own values (empty for a new one), its problems hidden again. */
  const reset = () => {
    setDraft(initial());
    setTouched(false);
  };
  return { draft, fields, ready, reset };
}

/** Saves a draft: creates a list, or updates `list`, and refreshes what shows lists. */
export function useSaveList(list?: FavoriteList) {
  const qc = useQueryClient();
  const write = useWrite(false, { flow: "list_save" });
  const save = (draft: ShopListDraft, onSaved: (saved: FavoriteList) => void) =>
    write.run(list ? "Saving…" : "Creating…", list ? "Saved." : "Created.", async () => {
      const saved = list ? await updateList(shopClient(), list.id, draft) : await createList(shopClient(), draft);
      await qc.invalidateQueries({ queryKey: ["favorite-lists"] });
      await qc.invalidateQueries({ queryKey: ["favorite-list", saved.id] });
      void reportListSaved(list ? "update" : "create", saved);
      onSaved(saved);
      return null;
    });
  return { save, busy: write.busy, error: write.state.kind === "failed" ? writeFailureText(write.state.error) : undefined };
}

export function ListEditor({ list, onSaved, onCancel }: { list?: FavoriteList; onSaved: (list: FavoriteList) => void; onCancel: () => void }) {
  const { draft, fields, ready } = useListDraft(list);
  const saving = useSaveList(list);
  return (
    <ShopListEditorDialog
      mode={list ? "edit" : "create"}
      fields={fields}
      busy={saving.busy}
      error={saving.error}
      onClose={onCancel}
      onSubmit={() => {
        if (ready()) void saving.save(draft, onSaved);
      }}
    />
  );
}

/** Asks before deleting a list; the items stay in the Shop. */
export function DeleteList({ list, onDeleted, onClose }: { list: FavoriteList; onDeleted: () => void; onClose: () => void }) {
  const qc = useQueryClient();
  const write = useWrite(false, { flow: "list_delete" });
  return (
    <ShopDeleteListDialog
      name={list.name}
      busy={write.busy}
      error={write.state.kind === "failed" ? writeFailureText(write.state.error) : undefined}
      onClose={onClose}
      onDelete={() =>
        void write.run("Deleting…", "Deleted.", async () => {
          await deleteList(shopClient(), list.id);
          await qc.invalidateQueries({ queryKey: ["favorite-lists"] });
          onDeleted();
          return null;
        })
      }
    />
  );
}
