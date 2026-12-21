import Std

/-!
One network and contract at a time. Events are already ordered by
(block_number, log_index). Splits at a fork keep or discard whole blocks.
The input ledger has exactly one copy of each canonical position.
-/
namespace Market

structure Row (α : Type) where
  height : Nat
  value : α
  deriving DecidableEq

-- Each projection reads the last qualifying observation. A missing observation
-- leaves the old value intact, even when other tokens changed in this window.
def applyRow (select : α → Option β) (old : Option (Row β)) (e : Row α) :=
  match select e.value with
  | none => old
  | some v => some (Row.mk e.height v)

def latest (select : α → Option β) (xs : List (Row α)) :=
  xs.foldl (applyRow select) none

-- A descending lookup is the DISTINCT ON query used by both projections.
def descending (select : α → Option β) (xs : List (Row α)) :=
  xs.reverse.findSome? (fun e => (select e.value).map (Row.mk e.height))

theorem lookup (select : α → Option β) (xs : List (Row α)) :
    descending select xs = latest select xs := by
  rw [← List.reverse_reverse xs]
  generalize xs.reverse = rev
  induction rev with
  | nil => rfl
  | cons e es ih =>
    unfold descending latest at ih ⊢
    simp at ih
    cases h : select e.value <;> simp [applyRow, h, ih]

def rewind (fork : Nat) (xs : List (Row α)) :=
  xs.filter (fun r => decide (r.height ≤ fork))

theorem retained (fork : Nat) (kept gone : List (Row α))
    (prefixBound : ∀ e ∈ kept, e.height ≤ fork)
    (suffixBound : ∀ e ∈ gone, fork < e.height) :
    rewind fork (kept ++ gone) = kept := by
  unfold rewind
  rw [List.filter_append, List.filter_eq_self.mpr, List.filter_eq_nil_iff.mpr]
  · simp
  · intro e he
    simp [Nat.not_le.mpr (suffixBound e he)]
  · intro e he
    simp [prefixBound e he]

theorem window (select : α → Option β) (xs ys : List (Row α)) :
    ys.foldl (applyRow select) (latest select xs) = latest select (xs ++ ys) := by
  simp [latest]

-- The sale window selects one row per key and conditionally replaces the
-- stored row. The guard prevents regression if an older window arrives.
def upsert (old next : Option (Row β)) : Option (Row β) :=
  match old, next with
  | _, none => old
  | none, some r => some r
  | some o, some r => if o.height ≤ r.height then some r else old

theorem provenance (select : α → Option β) (xs : List (Row α)) (r : Row β)
    (h : latest select xs = some r) : ∃ e ∈ xs, e.height = r.height := by
  rw [← lookup] at h
  unfold descending at h
  generalize he : xs.reverse = rev at h
  rw [← List.reverse_reverse xs, he]
  clear he
  induction rev with
  | nil => simp at h
  | cons e es ih =>
    cases hv : select e.value with
    | none =>
      simp [hv] at h
      obtain ⟨x, hx, hh⟩ := ih h
      exact ⟨x, by simp_all, hh⟩
    | some v =>
      simp [hv] at h
      exact ⟨e, by simp, by rw [← h]⟩

theorem advance (select : α → Option β) (kept next : List (Row α))
    (ordered : ∀ a ∈ kept, ∀ b ∈ next, a.height ≤ b.height) :
    upsert (latest select kept) (descending select next) = latest select (kept ++ next) := by
  have replace : latest select (kept ++ next) =
      (latest select next).orElse (fun _ => latest select kept) := by
    rw [← List.reverse_reverse next]
    generalize next.reverse = rev
    induction rev with
    | nil => simp [latest]
    | cons e es ih =>
      rw [List.reverse_cons, ← List.append_assoc, ← window, ← window select es.reverse, ih]
      cases h : select e.value <;> simp [applyRow, h]
  rw [lookup, replace]
  cases ho : latest select kept with
  | none => cases latest select next <;> rfl
  | some o =>
    cases hn : latest select next with
    | none => rfl
    | some n =>
      obtain ⟨a, ha, ea⟩ := provenance select kept o ho
      obtain ⟨b, hb, eb⟩ := provenance select next n hn
      have le : o.height ≤ n.height := by rw [← ea, ← eb]; exact ordered a ha b hb
      simp [upsert, le]

-- A row originating in the orphaned suffix has to be restored. Other rows
-- stay untouched. This also drops a token whose first sale was orphaned.
def restore (fork : Nat) (old retained : Option (Row β)) :=
  match old with
  | some r => if fork < r.height then retained else old
  | none => none

theorem restore_exact (select : α → Option β) (fork : Nat)
    (kept gone : List (Row α))
    (suffixBound : ∀ e ∈ gone, fork < e.height) :
    restore fork (latest select (kept ++ gone)) (latest select kept) = latest select kept := by
  rw [← window]
  suffices h : ∀ acc : Option (Row β),
      acc = latest select kept ∨ (∃ r, acc = some r ∧ fork < r.height) →
      restore fork (gone.foldl (applyRow select) acc) (latest select kept) = latest select kept from
    h _ (.inl rfl)
  induction gone with
  | nil =>
    intro acc h
    rcases h with rfl | ⟨r, rfl, hr⟩
    · cases latest select kept <;> simp [restore]
    · simp [restore, hr]
  | cons e tail ih =>
    intro acc h
    refine ih (fun x hx => suffixBound x (by simp [hx])) _ ?_
    unfold applyRow
    cases select e.value with
    | none => exact h
    | some v => exact .inr ⟨_, rfl, suffixBound e (by simp)⟩

structure Asset where
  token : Option Nat
  positivePrice : Bool
  mana : Bool
  trade : Bool
  otherLeg : Bool
  soldAt : Nat

-- sale_fold/last_sale.rs PUBLIC. A multi-leg trade has no public unit sale.
def publicSale (token : Nat) (a : Asset) : Option Nat :=
  if a.token == some token && a.positivePrice && a.mana && (!a.trade || !a.otherLeg)
  then some a.soldAt else none

-- A bundled trade cannot overwrite the previous qualifying sale.
theorem bundledTrade (token : Nat) (xs : List (Row Asset)) (e : Row Asset)
    (trade : e.value.trade = true) (bundle : e.value.otherLeg = true) :
    latest (publicSale token) (xs ++ [e]) = latest (publicSale token) xs := by
  simp [latest, applyRow, publicSale, trade, bundle]

theorem lastSaleReplay (token fork : Nat) (kept gone replacement : List (Row Asset))
    (newer : ∀ e ∈ replacement, fork < e.height)
    (prefixBound : ∀ e ∈ kept, e.height ≤ fork)
    (suffixBound : ∀ e ∈ gone, fork < e.height) :
    let select := publicSale token
    let retainedRows := rewind fork (kept ++ gone)
    let recovered := restore fork (latest select (kept ++ gone)) (descending select retainedRows)
    upsert recovered (descending select replacement) = latest select (kept ++ replacement) := by
  dsimp only
  rw [retained fork kept gone prefixBound suffixBound, lookup, restore_exact _ _ _ _ suffixBound]
  apply advance
  intro a ha b hb
  exact Nat.le_trans (prefixBound a ha) (Nat.le_of_lt (newer b hb))

structure Transfer where
  token : Nat
  recipient : Nat

-- nft_index.rs latest_transfer and NULLIF(to_address, zero).
-- No transfer is none. A burn leaves a row whose owner is none.
def owner (token : Nat) (t : Transfer) : Option (Option Nat) :=
  if t.token = token then some (if t.recipient = 0 then none else some t.recipient)
  else none

-- The NFT rewind deletes rows for keys touched by orphaned events, followed
-- by a refold of those keys. Other keys can retain their materialized owner.
theorem ownerReplay (token fork : Nat) (kept gone replacement : List (Row Transfer))
    (prefixBound : ∀ e ∈ kept, e.height ≤ fork)
    (suffixBound : ∀ e ∈ gone, fork < e.height) :
    let select := owner token
    let recovered := if gone.any (fun e => e.value.token == token)
      then descending select (rewind fork (kept ++ gone)) else latest select (kept ++ gone)
    replacement.foldl (applyRow select) recovered = latest select (kept ++ replacement) := by
  dsimp only
  rw [retained fork kept gone prefixBound suffixBound, lookup, ← window, ← window]
  suffices h : ∀ acc, (if gone.any (fun e => e.value.token == token)
      then acc else gone.foldl (applyRow (owner token)) acc) = acc by rw [h]
  clear suffixBound
  induction gone with
  | nil => simp
  | cons e es ih =>
    intro acc
    by_cases eq : e.value.token = token
    · simp [eq]
    · simpa [eq, applyRow, owner] using ih acc

theorem burn (token height : Nat) (xs : List (Row Transfer)) :
    latest (owner token) (xs ++ [⟨height, token, 0⟩]) = some ⟨height, none⟩ := by
  simp [latest, applyRow, owner]

end Market
#print axioms Market.lastSaleReplay
#print axioms Market.ownerReplay
#print axioms Market.burn

namespace Market.Bid

-- One token and bidder after the bidder's latest creation. Earlier history
-- is superseded by that creation. Other bidders can invalidate an open bid.
inductive Event where
  | accepted | cancelled | otherAccepted

inductive Status where
  | active | invalidated | accepted | cancelled

def step (status : Status) : Event → Status
  | .accepted => .accepted
  | .cancelled => .cancelled
  | .otherAccepted => if status matches .active then .invalidated else status

-- bid_fold_rows.sql first considers the latest event of this bidder.
-- With no terminal event, another bidder's acceptance invalidates the bid.
def query (xs : List (Row Event)) : Status :=
  match xs.reverse.find? (fun e => match e.value with
    | .otherAccepted => false
    | _ => true) with
  | some ⟨_, .accepted⟩ => .accepted
  | some ⟨_, .cancelled⟩ => .cancelled
  | _ => if xs.any (fun e => match e.value with
      | .otherAccepted => true
      | _ => false) then .invalidated else .active

def replay (xs : List (Row Event)) := xs.foldl (fun s e => step s e.value) Status.active

theorem status (xs : List (Row Event)) : query xs = replay xs := by
  rw [← List.reverse_reverse xs]
  generalize xs.reverse = rev
  induction rev with
  | nil => rfl
  | cons e es ih =>
    obtain ⟨height, kind⟩ := e
    rw [List.reverse_cons]
    unfold replay at ih ⊢
    rw [List.foldl_append, List.foldl_cons, List.foldl_nil, ← ih]
    unfold query
    cases kind <;> simp [step]
    split <;> simp [*]
    by_cases h : ∃ x ∈ es, (match x.value with | .otherAccepted => true | _ => false) = true <;> simp [h]

theorem reorg (fork : Nat) (kept gone replacement : List (Row Event))
    (prefixBound : ∀ e ∈ kept, e.height ≤ fork)
    (suffixBound : ∀ e ∈ gone, fork < e.height) :
    query (rewind fork (kept ++ gone) ++ replacement) = replay (kept ++ replacement) := by
  rw [retained fork kept gone prefixBound suffixBound, status]

-- The other bidder accepts on the discarded branch and cancels on the
-- replacement branch. That cancellation does not touch this bidder.
theorem reopen (fork : Nat) :
    let orphan : List (Row Event) := [⟨fork + 1, .otherAccepted⟩]
    query orphan = .invalidated ∧ query (rewind fork orphan) = .active := by
  simp [query, rewind]

end Market.Bid
#print axioms Market.bundledTrade
#print axioms Market.Bid.reorg
#print axioms Market.Bid.reopen
