// from: marketplace@f3956826:webapp/src/components/Modals/SaveToListModal, webapp/src/modules/favorites/sagas.ts (BULK_PICK_START, BULK_PICK_REQUEST)
// Copyright 2020 Metaverse Holdings Ltd. (marketplace), Apache-2.0.
// Save an item into any of the signed-in account's lists at once: the lists come back marked with
// whether the item is already in each, and saving sends one bulk pick/unpick for the difference.

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import { Alert, Button, ShopSaveToListsDialog } from "@dcl/one-ui";
import { sitesShopClient as shopClient } from "@/data/lib/auth/shop-client";
import { bulkPick, fetchLists } from "@shop/market/lib/favorites";
import { useListDraft, useSaveList } from "./ListEditor";
import { useWrite, writeFailureText } from "./kit";

export default function SaveToLists({ itemKey, itemName, onClose }: { itemKey: string; itemName: string; onClose: () => void }) {
  const qc = useQueryClient();
  const lists = useQuery({ queryKey: ["favorite-lists", "for-item", itemKey], queryFn: () => fetchLists(shopClient(), { first: 100, itemId: itemKey }) });
  // The reader's own choices over what the lists say: a list read again (after one is created) keeps them.
  const [chosen, setChosen] = useState<Record<string, boolean>>({});
  const [creating, setCreating] = useState(false);
  const write = useWrite(false, { flow: "save_to_list" });
  const newList = useListDraft();
  const creatingList = useSaveList();
  const results = lists.data?.results ?? [];
  const before = Object.fromEntries(results.map((l) => [l.id, !!l.isItemInList]));
  const checked = (id: string) => chosen[id] ?? !!before[id];
  const pickedFor = results.filter((l) => checked(l.id) && !before[l.id]).map((l) => l.id);
  const unpickedFrom = results.filter((l) => !checked(l.id) && before[l.id]).map((l) => l.id);
  return (
    <ShopSaveToListsDialog
      itemName={itemName}
      loading={lists.isPending}
      loadError={
        lists.isError ? (
          <Alert
            tone="error"
            action={
              <Button size="sm" variant="secondary" onClick={() => void lists.refetch()}>
                Try again
              </Button>
            }
          >
            We could not load your lists.
          </Alert>
        ) : undefined
      }
      rows={results.map((l) => ({ id: l.id, name: l.isDefaultList ? "Favorites" : l.name, isPrivate: l.isPrivate, itemsCount: l.itemsCount, checked: checked(l.id) }))}
      onToggle={(id, on) => setChosen((c) => ({ ...c, [id]: on }))}
      onCreate={() => {
        newList.reset();
        setCreating(true);
      }}
      saveDisabled={pickedFor.length === 0 && unpickedFrom.length === 0}
      busy={write.busy}
      error={write.state.kind === "failed" ? writeFailureText(write.state.error) : undefined}
      onClose={onClose}
      onSave={() =>
        void write.run("Saving…", "Saved.", async () => {
          await bulkPick(shopClient(), itemKey, pickedFor, unpickedFrom);
          await qc.invalidateQueries({ queryKey: ["favorite-lists"] });
          await qc.invalidateQueries({ queryKey: ["favorite-list-items"] });
          onClose();
          return null;
        })
      }
      create={
        creating
          ? {
              fields: newList.fields,
              busy: creatingList.busy,
              error: creatingList.error,
              onCancel: () => setCreating(false),
              onSubmit: () => {
                if (!newList.ready()) return;
                // The new list is the reader's choice: it comes back checked, the item not saved into it until Save.
                void creatingList.save(newList.draft, (saved) => {
                  setCreating(false);
                  setChosen((c) => ({ ...c, [saved.id]: true }));
                  void lists.refetch();
                });
              },
            }
          : undefined
      }
    />
  );
}
