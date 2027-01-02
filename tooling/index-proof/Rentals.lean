import Std

/-!
The status and the rent of a rental listing, as shop/src/rentals/index.rs derives
them from the logs of the Rentals contract. A listing is settled for a log when a
fold of that whole log has nothing to write for it. A stored rent that the log
lacks is `ahead` until the walk passes its start: it can be real, so no fold
touches it, and a rebuild is asked for at that time.

* `incremental`: for a listing that was settled before a window, the fold of
  the window writes what a fold of the whole log writes. The listing is then
  settled for the whole log (`settles`), if its rent was not ahead.
* `asksAgain`: a fold that leaves a rent ahead leaves a request for its start, which
  `incremental` relies on. `givenUp` is a rent that never comes, with and without it.
* `refreshStands`: a refresh leaves a settled listing as it is, for every
  published block below the events that are stored but not folded.
* `refreshWrites`: a refresh writes nothing, or what a fold of the whole log writes.
* `created`: a new listing is open for the whole log when it commits.
* `followed`: once the walk has folded what it stored, a created listing has the
  status and the rent of the whole log, so no window that closes it is missed.
* `forward`: one fold of a settled listing whose rent is not ahead, over a log that
  grew, keeps its status or moves it up in the order open, cancelled, executed,
  claimed. Other writers of the status are not covered.

Waiting for #6399: a rent ahead of the walk, and what is left of an earlier rent.
Waiting for #6269: the check of a new listing under the cursor's lock.
Waiting for #6385: a refresh that writes only where all events agree.

Assumptions:
* One network and one Rentals contract: every leg of the queries filters on
  both. Addresses and signatures are numbers: the tables hold them in lower
  case, except signatures.rentals.signature, which is stored as sent and which
  the SQL lowers.
* A log is complete and in the order of (block_number, log_index), so its
  first match is ORDER BY ... LIMIT 1. Blocks are past 0.
* No rewind and no operator's rebuild. `rewinds` shows what they undo.
* The listing is settled before the window or the refresh. The code does not
  ensure it for every row, for example for a listing stored after the event that
  closes it, or one that a rewind should reopen while another holds the asset
  (`unsettled`).
* A listing stored with a rent ahead of the walk comes with a request for its
  start, as the import writes it, and that start is the time of the rent's block.
* A refresh commits only when the cursor is the one it read first, so all its
  queries read one log.
* `step` states the locks and the snapshots that a new listing relies on. There
  the walk and one create run, no refresh and no other writer of the listing.
* The order of the verdict's branches and the comparisons with the nonces are
  tied to the code by the table of RentalCases.lean, not by a theorem. The request
  is in no table.
-/
namespace Rentals

-- shop.rental_event, the columns that VERDICT_SQL reads.
inductive Kind where
  | rented (signature asset tenant days : Nat)
  | claimed (asset : Nat)
  | assetIndex (signer asset index : Nat)
  | signerIndex (signer index : Nat)
  | contractIndex (index : Nat) deriving DecidableEq
structure Event where
  (block index time : Nat)
  kind : Kind deriving DecidableEq
abbrev Log := List Event
-- (block_number, log_index), compared as a pair.
def before (a b : Event) : Bool :=
  decide (a.block < b.block) || (a.block == b.block && decide (a.index < b.index))

-- What the lessor signed.
structure Offer where
  (asset lessor signature contractNonce signerNonce assetNonce : Nat)

inductive Status where
  | opened | cancelled | executed | claimed deriving DecidableEq
inductive Reason where
  | nonce | transferred | dissolved | expired deriving DecidableEq

-- The columns of signatures.rentals and rental_listings that a fold writes.
-- `terms` are the start, the tenant and the days, which are always set together.
structure Row where
  status : Status
  reason : Option Reason
  terms : Option (Nat × Nat × Nat) deriving DecidableEq
def isRent (o : Offer) (e : Event) : Bool :=
  match e.kind with
  | .rented s a _ _ => s == o.signature && a == o.asset
  | _ => false

-- An index above the signed nonce. The query compares the greatest index, which
-- is above the nonce exactly when one of them is.
def raises (o : Offer) (e : Event) : Bool :=
  match e.kind with
  | .contractIndex n => decide (o.contractNonce < n)
  | .signerIndex s n => s == o.lessor && decide (o.signerNonce < n)
  | .assetIndex s a n => s == o.lessor && a == o.asset && decide (o.assetNonce < n)
  | _ => false

-- fn verdict, over (rented, claimed, invalidated).
def statusOf : Bool → Bool → Bool → Status
  | true, true, _ => .claimed
  | true, false, _ => .executed
  | false, _, true => .cancelled
  | false, _, false => .opened
def claims (o : Offer) (rent e : Event) : Bool := e.kind == .claimed o.asset && before rent e
def status (o : Offer) (log : Log) : Status :=
  let rent := log.find? (isRent o)
  statusOf rent.isSome (rent.any fun r => log.any (claims o r)) (log.any (raises o))
abbrev Terms := Nat × Nat × Nat
def termsOf (e : Event) : Option Terms :=
  match e.kind with
  | .rented _ _ tenant days => some (e.time, tenant, days)
  | _ => none
def rentOf (o : Offer) (log : Log) : Option Terms := (log.find? (isRent o)).bind termsOf

-- `ahead` of VERDICT_SQL: a stored rent that the log lacks and that starts after
-- `walked`, the time of the cursor's last block, 0 when that is not known.
def ahead (walked : Nat) (o : Offer) (log : Log) (row : Row) : Bool :=
  (log.find? (isRent o)).isNone && (row.status == .executed || row.status == .claimed) &&
    row.terms.any fun rent => decide (walked < rent.1)

-- fn fold_may_write: of the cancelled listings only a nonce one reopens.
def mayWrite (row : Row) (s : Status) : Bool :=
  decide (s ≠ row.status ∧ ¬(row.status = .cancelled ∧ row.reason ≠ some .nonce ∧ s = .opened))

-- The CTE `listing`: `since` none is a rebuild. A window reads a cancelled
-- listing again for a rent of its signature, whatever the asset (`new_rent`).
def listed (since : Option Nat) (o : Offer) (log : Log) (row : Row) : Bool :=
  match since, row.status with
  | none, _ | _, .opened | _, .executed => true
  | _, .claimed => false
  | some b, .cancelled => log.any fun e => decide (b < e.block) &&
      match e.kind with
      | .rented s _ _ _ => s == o.signature
      | _ => false

-- The CTE `touched`: the asset, the lessor's index or the contract's index.
def touches (o : Offer) (e : Event) : Bool :=
  match e.kind with
  | .rented _ a _ _ | .claimed a | .assetIndex _ a _ => a == o.asset
  | .signerIndex s _ => s == o.lessor
  | .contractIndex _ => true
def touched (since : Option Nat) (o : Offer) (log : Log) : Bool :=
  since.all fun b => log.any fun e => decide (b < e.block) && touches o e

-- `leftover`: the status stays, and the rent on the row was of an earlier log.
structure Verdict where
  status : Status
  terms : Option Terms
  leftover : Bool deriving DecidableEq
def verdict (o : Offer) (log : Log) (row : Row) : Verdict :=
  ⟨status o log, rentOf o log, !mayWrite row (status o log) && (rentOf o log).isNone⟩

-- fn read_verdicts for one listing. It has at most one row there: `new_rent` is
-- DISTINCT and the read of the rent has LIMIT 1.
def differs (o : Offer) (log : Log) (row : Row) : Bool :=
  mayWrite row (status o log) || decide (rentOf o log ≠ row.terms)
def changed (walked : Nat) (since : Option Nat) (o : Offer) (log : Log) (row : Row) :
    Option Verdict :=
  if listed since o log row && touched since o log && !ahead walked o log row && differs o log row
  then some (verdict o log row) else none

-- What a write finds: the listing is past its expiration, or another valid
-- listing of the asset is open or reopens first.
structure Moment where
  (expired taken : Bool)

-- fn apply_verdicts: `reopen` for an open verdict and for a leftover, else the
-- closing UPDATE. A listing that cannot reopen loses the rent, and ends as
-- cancelled when it was rented.
def write (m : Moment) (v : Verdict) (row : Row) : Row :=
  if v.status = .opened ∨ v.leftover then
    let cleared := if row.status = .opened ∨ row.status = .cancelled then
      {row with terms := none} else row
    if v.leftover then cleared
    else if m.expired then
      if row.status = .cancelled then cleared else ⟨.cancelled, some .expired, none⟩
    else if m.taken then
      if row.status = .opened ∨ row.status = .cancelled then cleared else ⟨.cancelled, none, none⟩
    else ⟨.opened, none, none⟩
  else if row.status = .cancelled ∧ v.status = .cancelled then row
  else
    ⟨v.status,
      if v.status ≠ .cancelled then none
      else if row.status = .opened ∧ m.expired then some .expired else some .nonce,
      v.terms⟩

def fold (m : Moment) (walked : Nat) (since : Option Nat) (o : Offer) (log : Log) (row : Row) :
    Row :=
  match changed walked since o log row with
  | none => row
  | some v => write m v row

-- The `rental_listing_import` row, a time. A fold that finds the walk past it takes
-- it and is a rebuild. One that leaves a rent ahead puts back its start.
def sinceOf (walked : Nat) (request since : Option Nat) : Option Nat :=
  if request.any fun time => decide (time ≤ walked) then none else since
def requestAfter (walked : Nat) (request since : Option Nat) (o : Offer) (log : Log) (row : Row) :
    Option Nat :=
  let left := request.filter fun time => decide (walked < time)
  let from' := sinceOf walked request since
  if listed from' o log row && touched from' o log && ahead walked o log row then
    row.terms.map fun rent => (left.map (min rent.1)).getD rent.1
  else left

def Settled (walked : Nat) (o : Offer) (log : Log) (row : Row) : Prop :=
  ahead walked o log row = true ∨ differs o log row = false

/-! ### A log that grows -/

variable {m : Moment} {o : Offer} {old new log : Log} {row : Row}
  {since published walked later : Nat}

def rank : Status → Nat
  | .opened => 0 | .cancelled => 1 | .executed => 2 | .claimed => 3
theorem rises : ∀ a b c a' b' c' : Bool, (a → a') → (a → b → b') → (c → c') →
    rank (statusOf a b c) ≤ rank (statusOf a' b' c') := by decide

theorem grows (o : Offer) (old new : Log) : rank (status o old) ≤ rank (status o (old ++ new)) := by
  apply rises <;> simp only [List.find?_append, List.any_append] <;>
    cases old.find? (isRent o) <;> simp +contextual

theorem rented : 2 ≤ rank (status o log) ↔ ∃ e ∈ log, isRent o e = true := by
  have two : ∀ a b c : Bool, 2 ≤ rank (statusOf a b c) ↔ a = true := by decide
  rw [status, two, List.find?_isSome]

-- Events that do not touch the listing leave its status and its rent as they were.
theorem quiet (h : ∀ e ∈ new, touches o e = false) :
    status o (old ++ new) = status o old ∧ rentOf o (old ++ new) = rentOf o old := by
  have no : ∀ e ∈ new, isRent o e = false ∧ raises o e = false ∧ ∀ r, claims o r e = false := by
    intro e mem
    have := h e mem
    cases k : e.kind <;> simp_all [touches, isRent, raises, claims]
  have rent : new.find? (isRent o) = none := by simp +contextual [no]
  have raise : new.any (raises o) = false := by simp +contextual [no]
  have claim : ∀ r, new.any (claims o r) = false := by simp +contextual [no]
  simp [status, rentOf, List.find?_append, List.any_append, rent, raise, claim]

theorem rentIsSome : (rentOf o log).isSome = (log.find? (isRent o)).isSome := by
  cases h : log.find? (isRent o) with
  | none => simp [rentOf, h]
  | some e =>
    have own := List.find?_some h
    cases k : e.kind <;> simp_all [rentOf, termsOf, isRent]

theorem rentedIff : rentOf o log = none ↔ rank (status o log) < 2 := by
  have two : ∀ a b c : Bool, rank (statusOf a b c) < 2 ↔ a = false := by decide
  rw [status, two, ← rentIsSome]
  cases rentOf o log <;> simp

-- The first rent stays the first.
theorem keepsRent (h : rentOf o old ≠ none) : rentOf o (old ++ new) = rentOf o old := by
  have : (old.find? (isRent o)).isSome := by
    rw [← rentIsSome]; cases r : rentOf o old <;> simp_all
  obtain ⟨e, he⟩ := Option.isSome_iff_exists.mp this
  simp [rentOf, List.find?_append, he]

theorem aheadRent (h : ahead walked o log row = true) :
    rentOf o log = none ∧ (row.status = .executed ∨ row.status = .claimed) ∧
      ∃ rent, row.terms = some rent ∧ walked < rent.1 := by
  simp only [ahead, Bool.and_eq_true, Option.any_eq_true, decide_eq_true_eq, Bool.or_eq_true,
    beq_iff_eq] at h
  refine ⟨?_, h.1.2, h.2⟩
  have := rentIsSome (o := o) (log := log)
  rw [Option.isNone_iff_eq_none.mp h.1.1] at this
  simpa using this

theorem notAhead (same : rentOf o log ≠ none ∨ row.status = .opened ∨ row.status = .cancelled) :
    ahead walked o log row = false := by
  refine Bool.eq_false_iff.mpr fun h => ?_
  have := aheadRent h
  rcases same with s | s | s <;> simp_all

/-! ### 1. The fold of a window and the fold of the whole log -/

-- What the row of an ahead rent relies on: the request at or before its start, and
-- in the log only a rent of that start, in a block that the walk has passed.
structure Asked (walked : Nat) (request : Option Nat) (o : Offer) (new : Log) (row : Row) :
    Prop where
  request : ∃ time, request = some time ∧ ∀ rent, row.terms = some rent → time ≤ rent.1
  start : ∀ e ∈ new, isRent o e = true → e.time ≤ walked ∧ ∀ rent, row.terms = some rent →
    rent.1 = e.time

theorem sameDiffers (late : ∀ e ∈ new, since < e.block) (settled : differs o old row = false) :
    changed later (some since) o (old ++ new) row = changed later none o (old ++ new) row := by
  have up := grows o old new
  simp only [differs, Bool.or_eq_false_iff, decide_eq_false_iff_not, Decidable.not_not] at settled
  by_cases may : differs o (old ++ new) row = true
  case neg => simp [changed, may]
  have touch : touched (some since) o (old ++ new) = true := by
    refine Classical.byContradiction fun untouched => ?_
    simp only [touched, Option.all_some, Bool.not_eq_true, List.any_eq_false] at untouched
    have same := quiet (old := old) (new := new) fun e mem => by
      simpa [late e mem] using untouched e (by simp [mem])
    simp [differs, same, settled] at may
  have list : listed (some since) o (old ++ new) row = true := by
    have rent := @keepsRent o old new
    cases st : row.status with
    | opened | executed => simp [listed, st]
    | claimed =>
      have low := rentedIff (o := o) (log := old)
      cases a : status o old <;> cases b : status o (old ++ new) <;>
        simp_all [mayWrite, rank, differs]
    | cancelled =>
      have none_old : rank (status o old) < 2 := by
        cases a : status o old <;> simp_all [mayWrite, rank]
      have ends : 2 ≤ rank (status o (old ++ new)) := by
        refine Classical.byContradiction fun low => ?_
        have r := rentedIff.mpr none_old
        have r' := rentedIff.mpr (Nat.not_le.mp low)
        cases a : status o old <;> cases b : status o (old ++ new) <;>
          simp_all [mayWrite, rank, differs]
      rw [← Nat.not_le, rented] at none_old
      rw [rented] at ends
      obtain ⟨e, mem, own⟩ := ends
      have mem : e ∈ new := (List.mem_append.mp mem).resolve_left fun m => none_old ⟨e, m, own⟩
      simp only [listed, st, List.any_eq_true]
      refine ⟨e, by simp [mem], ?_⟩
      cases k : e.kind <;> simp_all [isRent]
  rw [changed, list, touch]
  rfl

theorem incremental {request : Option Nat} (late : ∀ e ∈ new, since < e.block)
    (settled : Settled walked o old row)
    (asked : ahead walked o old row = true → Asked later request o new row) :
    fold m later (sinceOf later request (some since)) o (old ++ new) row =
      fold m later none o (old ++ new) row := by
  unfold fold
  by_cases due : (request.any fun time => decide (time ≤ later)) = true
  · simp [sinceOf, due]
  simp only [sinceOf, due, Bool.false_eq_true, ite_false]
  rcases settled with was | settled
  case inr => rw [sameDiffers late settled]
  obtain ⟨⟨time, eq, before⟩, start⟩ := asked was
  obtain ⟨none_old, rents, rent, terms, _⟩ := aheadRent was
  have less := before rent terms
  simp [eq] at due
  have none_new : (old ++ new).find? (isRent o) = none := by
    have no := rentIsSome (o := o) (log := old)
    rw [none_old] at no
    simp only [List.find?_append, Option.or_eq_none_iff, List.find?_eq_none, Bool.not_eq_true]
    refine ⟨fun e mem => ?_, fun e mem => Bool.eq_false_iff.mpr fun own => ?_⟩
    · cases own : isRent o e <;> simp_all
    · have := start e mem own
      have := this.2 rent terms
      omega
  have still : ahead later o (old ++ new) row = true := by
    simp only [ahead, none_new, terms, Option.any_some, Bool.and_eq_true, Bool.or_eq_true,
      beq_iff_eq, decide_eq_true_eq]
    exact ⟨⟨rfl, rents⟩, by omega⟩
  simp [changed, still]

-- After a fold that leaves a rent ahead, there is a request no later than its start.
theorem asksAgain {request since : Option Nat} (asked : ∀ rent, row.terms = some rent →
      ∃ time, request = some time ∧ time ≤ rent.1)
    (leaves : ahead walked o log row = true) :
    ∃ time rent, requestAfter walked request since o log row = some time ∧
      row.terms = some rent ∧ time ≤ rent.1 := by
  obtain ⟨_, _, rent, terms, before⟩ := aheadRent leaves
  obtain ⟨time, eq, less⟩ := asked rent terms
  simp only [requestAfter, eq, terms, leaves, Bool.and_true, Option.map_some]
  split
  · refine ⟨_, rent, rfl, rfl, ?_⟩
    cases h : (some time).filter fun time => decide (walked < time) <;> simp <;> omega
  · rename_i no
    by_cases due : time ≤ walked
    · simp [sinceOf, due, listed, touched] at no
    · exact ⟨time, rent, by simp; omega, rfl, less⟩

theorem changedIs {since : Option Nat} {v : Verdict} (h : changed walked since o log row = some v) :
    v = verdict o log row ∧ differs o log row = true ∧ ahead walked o log row = false ∧
      changed walked none o log row = some v := by
  unfold changed at h ⊢
  split at h <;> simp_all [listed, touched]

theorem unchanged : changed walked none o log row = none ↔ Settled walked o log row := by
  simp only [changed, listed, touched, Option.all_none, Settled, Bool.true_and]
  cases ahead walked o log row <;> cases differs o log row <;> simp

-- A log that grew gives no open verdict and leaves nothing over.
theorem closes (settled : differs o old row = false) (may : differs o (old ++ new) row = true) :
    (verdict o (old ++ new) row).status ≠ .opened ∧ (verdict o (old ++ new) row).leftover = false ∧
      ¬(row.status = .cancelled ∧ (verdict o (old ++ new) row).status = .cancelled) := by
  have up := grows o old new
  have low := rentedIff (o := o) (log := old)
  have high := rentedIff (o := o) (log := old ++ new)
  have keep := @keepsRent o old new
  simp only [differs, Bool.or_eq_false_iff, Bool.or_eq_true, decide_eq_true_eq,
    decide_eq_false_iff_not, Decidable.not_not] at settled may
  obtain ⟨same, terms⟩ := settled
  cases r : rentOf o old <;> cases r' : rentOf o (old ++ new) <;>
    cases a : status o old <;> cases b : status o (old ++ new) <;> cases st : row.status <;>
    simp_all [mayWrite, rank, verdict]

theorem written (m : Moment) {v : Verdict} (closing : v.status ≠ .opened ∧ v.leftover = false ∧
    ¬(row.status = .cancelled ∧ v.status = .cancelled)) :
    (write m v row).status = v.status ∧ (write m v row).terms = v.terms := by
  simp [write, closing.1, closing.2.1, closing.2.2]

theorem agrees (same : row.status = status o log) (terms : row.terms = rentOf o log) :
    differs o log row = false := by simp [differs, mayWrite, same, terms]

theorem settles (m : Moment) (settled : Settled walked o old row)
    (reached : ahead walked o old row = false) :
    Settled later o (old ++ new) (fold m later none o (old ++ new) row) := by
  have settled := settled.resolve_left (by simp [reached])
  unfold fold
  split
  · exact unchanged.mp (by assumption)
  · rename_i v h
    obtain ⟨rfl, may, _⟩ := changedIs h
    obtain ⟨st, terms⟩ := written m (closes settled may)
    exact .inr (agrees st terms)

theorem follows (m : Moment) (same : row.status = status o old) (terms : row.terms = rentOf o old) :
    let after := fold m later none o (old ++ new) row
    after.status = status o (old ++ new) ∧ after.terms = rentOf o (old ++ new) := by
  have settled := agrees same terms
  have up := grows o old new
  unfold fold
  split
  · rename_i none_
    rcases unchanged.mp none_ with away | done
    · obtain ⟨none_new, rents, rent, eq, _⟩ := aheadRent away
      have := keepsRent (o := o) (old := old) (new := new) (by simp [← terms, eq])
      simp [none_new, ← terms, eq] at this
    · simp only [differs, Bool.or_eq_false_iff, decide_eq_false_iff_not, Decidable.not_not] at done
      refine ⟨?_, done.2.symm⟩
      have done := done.1
      rw [← same] at up
      revert up done
      unfold mayWrite
      generalize status o (old ++ new) = b
      cases row.status <;> cases b <;> simp [rank]
  · rename_i v h
    obtain ⟨rfl, may, _⟩ := changedIs h
    exact written m (closes settled may)

/-! ### 2. The refresh of one listing -/

def upTo (published : Nat) (log : Log) : Log := log.filter fun e => decide (e.block ≤ published)

theorem cut (published : Nat) (ordered : log.Pairwise (·.block ≤ ·.block)) :
    ∃ rest, log = upTo published log ++ rest := by
  induction log with
  | nil => exact ⟨[], rfl⟩
  | cons e es ih =>
    obtain ⟨head, tail⟩ := List.pairwise_cons.mp ordered
    by_cases h : e.block ≤ published
    · obtain ⟨rest, eq⟩ := ih tail
      exact ⟨rest, by simpa [upTo, h] using eq⟩
    · have : upTo published es = [] := List.filter_eq_nil_iff.mpr (by grind)
      exact ⟨e :: es, by simp_all [upTo]⟩

-- fn fold_listing, in a try that commits. The query bounded by the published block
-- knows the walked time only when no later block is stored.
def refresh (m : Moment) (published last walked : Nat) (o : Offer) (log : Log) (row : Row) : Row :=
  let bounded := changed (if last ≤ published then walked else 0) (some 0) o (upTo published log) row
  if bounded = changed walked (some 0) o log row then
    match bounded with
    | none => row
    | some v => write m v row
  else row

-- `old` is folded, at the time `walked`. `new` is stored past it.
theorem refreshStands {last : Nat} (ordered : old.Pairwise (·.block ≤ ·.block))
    (late : ∀ e ∈ new, published < e.block) (settled : Settled walked o old row)
    (tip : last ≤ published → new = [] ∧ later = walked) :
    refresh m published last later o (old ++ new) row = row := by
  have none_new : upTo published new = [] := List.filter_eq_nil_iff.mpr (by grind)
  unfold refresh
  generalize hw : (if last ≤ published then later else 0) = w
  dsimp only
  by_cases both : changed w (some 0) o (upTo published (old ++ new)) row =
    changed later (some 0) o (old ++ new) row
  case neg => simp [both]
  rw [ite_eq_left both]
  cases first : changed w (some 0) o (upTo published (old ++ new)) row with
  | none => rfl
  | some v => ?_
  exfalso
  have second := both.symm.trans first
  by_cases at_tip : last ≤ published
  · obtain ⟨rfl, rfl⟩ := tip at_tip
    have := (changedIs second).2.2.2
    rw [List.append_nil] at this
    rw [unchanged.mpr settled] at this
    contradiction
  obtain rfl : 0 = w := by simpa [at_tip] using hw
  rw [upTo, List.filter_append, ← upTo, ← upTo, none_new, List.append_nil] at first
  obtain ⟨e, _, near, _⟩ := changedIs first
  obtain ⟨e', may, _, _⟩ := changedIs second
  have stat : status o (upTo published old) = status o (old ++ new) :=
    congrArg Verdict.status (e.symm.trans e')
  have rents : rentOf o (upTo published old) = rentOf o (old ++ new) :=
    congrArg Verdict.terms (e.symm.trans e')
  obtain ⟨rest, eq⟩ := cut published ordered
  have low := grows o (upTo published old) rest
  have high := grows o old new
  have keep := @keepsRent o old new
  rw [← eq] at low
  rw [← stat] at high
  have ends : ∀ a b, rank a ≤ rank b → rank b ≤ rank a → b = a := by
    intro a b; cases a <;> cases b <;> simp [rank]
  have whole : status o old = status o (old ++ new) := (ends _ _ low high).trans stat
  have terms : rentOf o old = rentOf o (old ++ new) := by
    by_cases r : rentOf o old = none
    · rw [r]
      exact (rentedIff.mpr (whole ▸ rentedIff.mp r)).symm
    · exact (keep r).symm
  rcases settled with away | settled
  · obtain ⟨none_old, rented', rent, eq', less⟩ := aheadRent away
    have gone : (upTo published old).find? (isRent o) = none := by
      have := rentIsSome (o := o) (log := upTo published old)
      rw [rents, ← terms, none_old] at this
      simpa using this.symm
    rcases rented' with st | st <;>
      simp [ahead, gone, st, eq'] at near <;> omega
  · rw [show differs o old row = differs o (old ++ new) row by unfold differs; rw [whole, terms],
      may] at settled
    contradiction

theorem refreshWrites {last : Nat} : refresh m published last walked o log row = row ∨
    refresh m published last walked o log row = fold m walked none o log row := by
  unfold refresh
  generalize (if last ≤ published then walked else 0) = w
  dsimp only
  by_cases both : changed w (some 0) o (upTo published log) row = changed walked (some 0) o log row
  case neg => simp [both]
  rw [ite_eq_left both]
  cases first : changed w (some 0) o (upTo published log) row with
  | none => exact .inl rfl
  | some v => exact .inr (by rw [fold, (changedIs (both.symm.trans first)).2.2.2])

/-! ### 3. A new listing beside the walk -/

def fresh : Row := ⟨.opened, none, none⟩
-- fn already_closed.
def alreadyClosed (walked : Nat) (o : Offer) (log : Log) : Bool :=
  (changed walked (some 0) o log fresh).isSome

theorem closedIff (positive : ∀ e ∈ log, 0 < e.block) :
    alreadyClosed walked o log = false ↔ status o log = .opened := by
  have := sameDiffers (o := o) (old := []) (row := fresh) (later := walked) positive rfl
  rw [List.nil_append] at this
  have near : ahead walked o log fresh = false := notAhead (.inr (.inl rfl))
  have rent := rentedIff (o := o) (log := log)
  rw [alreadyClosed, this]
  cases h : status o log <;>
    simp_all [changed, listed, touched, differs, mayWrite, fresh, rank]

-- The steps of a create after its insert, and their order in the route.
inductive Do where
  | lock | check | commit deriving DecidableEq
def route : List Do := [.lock, .check, .commit]
-- What a statement that starts now sees. `through` is fold_through, `fold` the
-- verdict that the running fold has read, `todo` the steps left of the create
-- and `locked` whether it holds the cursor row.
structure Sys where
  log : Log
  last : Nat
  through : Option Nat
  fold : Option (Option Verdict)
  row : Option Row
  todo : List Do
  locked : Bool
inductive Action where
  | window (es : Log) (next : Nat) | read (walked : Nat) (rebuild : Bool)
  | write (m : Moment) (marked : Bool) | stop | create (walked : Nat)

-- Each action is one READ COMMITTED statement when it takes its snapshot, or
-- one commit. The writers are the walk and one create:
-- * a window's events and last_block commit together. Its UPDATE of the cursor
--   waits while a create holds that row FOR SHARE, so the row must exist;
-- * a fold can be a rebuild, which an import asks for;
-- * the walk is one sequence. No window commits inside a fold. fold_through is
--   recorded after the fold's commit, or not at all (`marked`), and a fold can
--   be rolled back (`stop`);
-- * the insert comes first and is no step: nobody else sees the listing before
--   the create commits.
def step (o : Offer) (s : Sys) : Action → Option Sys
  | .window es next =>
    if s.fold = none ∧ s.locked = false ∧ s.last < next ∧
        ∀ e ∈ es, s.last < e.block ∧ e.block ≤ next
    then some {s with log := s.log ++ es, last := next} else none
  | .read walked rebuild =>
    if s.fold = none then
      let since := if rebuild then none else s.through
      some {s with fold := some (s.row.bind (changed walked since o s.log))}
    else none
  | .write m marked => s.fold.map fun v => {s with
      row := s.row.map fun r => (v.map (write m · r)).getD r
      through := if marked then some s.last else s.through
      fold := none}
  | .stop => some {s with fold := none}
  | .create walked => match s.todo with
    | [] => none
    | .lock :: rest => some {s with todo := rest, locked := true}
    | .check :: rest =>
      if alreadyClosed walked o s.log then some {s with todo := [], locked := false}
      else some {s with todo := rest}
    | .commit :: _ => some {s with todo := [], locked := false, row := some fresh}

def run (o : Offer) (s : Sys) (actions : List Action) : Option Sys := actions.foldlM (step o) s

-- `stored`: the row is settled for a part of the log that holds every event
-- up to fold_through.
structure Sound (o : Offer) (s : Sys) : Prop where
  bounds : ∀ e ∈ s.log, 0 < e.block ∧ e.block ≤ s.last
  mark : ∀ t, s.through = some t → t ≤ s.last
  place : (s.todo, s.locked) ∈
    [(route, false), ([.check, .commit], true), ([.commit], true), ([], false)]
  unseen : s.todo ≠ [] → s.row = none
  passed : s.todo = [.commit] → status o s.log = .opened
  stored : ∀ r, s.row = some r → ∃ old new, s.log = old ++ new ∧
    (∀ t, s.through = some t → ∀ e ∈ new, t < e.block) ∧ r.status = status o old ∧ r.terms = rentOf o old
  reading : ∀ v, s.fold = some v → ∃ walked, v = s.row.bind (changed walked none o s.log)

theorem soundStep {s t : Sys} {a : Action} (ok : Sound o s) (h : step o s a = some t) :
    Sound o t := by
  obtain ⟨bounds, mark, place, unseen, passed, stored, reading⟩ := ok
  cases a <;> simp only [step, Option.ite_none_right_eq_some, Option.some.injEq,
    Option.map_eq_some_iff] at h
  case window es next =>
    obtain ⟨⟨idle, free, up, inside⟩, rfl⟩ := h
    refine ⟨by grind, by grind, place, unseen, fun (p : s.todo = _) => ?_, fun r hr => ?_,
      by simp [idle]⟩
    · simp [p, free, route] at place
    · obtain ⟨old, new, eq, late, settled⟩ := stored r hr
      exact ⟨old, new ++ es, by simp [eq], by grind, settled⟩
  case read walked rebuild =>
    obtain ⟨_, rfl⟩ := h
    refine ⟨bounds, mark, place, unseen, passed, stored, fun v hv => ⟨walked, ?_⟩⟩
    cases hv
    cases rebuild <;> cases hr : s.row <;> cases ht : s.through <;> try rfl
    obtain ⟨old, new, eq, late, same, terms⟩ := stored _ hr
    simpa [eq] using sameDiffers (late _ ht) (agrees same terms)
  case write m marked =>
    obtain ⟨v, hv, rfl⟩ := h
    refine ⟨bounds, by cases marked <;> simp_all, place, fun c => by simp [unseen c], passed,
      fun q hq => ⟨s.log, [], by simp, by simp, ?_⟩, by simp⟩
    obtain ⟨r, hr, rfl⟩ := Option.map_eq_some_iff.mp hq
    obtain ⟨old, new, eq, _, same, terms⟩ := stored r hr
    obtain ⟨walked, was⟩ := reading v hv
    have done := follows (new := new) (later := walked) m same terms
    rw [← eq, fold] at done
    rw [was, hr]
    cases c : changed walked none o s.log r <;> simpa [c] using done
  case stop =>
    cases h
    exact ⟨bounds, mark, place, unseen, passed, stored, by simp⟩
  case create walked =>
    have closing := closedIff (o := o) (walked := walked) fun e m => (bounds e m).1
    simp only [route, List.mem_cons, Prod.mk.injEq, List.not_mem_nil, or_false] at place
    rcases place with ⟨a, b⟩ | ⟨a, b⟩ | ⟨a, b⟩ | ⟨a, b⟩ <;> simp only [a] at h
    case inr.inr.inl =>
      cases h
      have free : fresh.status = status o s.log := (passed a).symm
      have bare : fresh.terms = rentOf o s.log :=
        (rentedIff.mpr (by rw [passed a]; decide)).symm
      refine ⟨bounds, mark, by simp, by simp, by simp, fun r hr => ?_, fun v hv => ?_⟩
      · cases hr
        exact ⟨s.log, [], by simp, by simp, free, bare⟩
      · obtain ⟨walked, was⟩ := reading v hv
        rw [was, unseen (by simp [a])]
        exact ⟨walked, (unchanged.mpr (.inr (agrees free bare))).symm⟩
    case inr.inr.inr => contradiction
    all_goals
      have none_yet := unseen (by simp [a])
      try split at h
      all_goals
        cases h
        constructor <;> simp_all [route]

-- Where the walk may be when a create begins.
def Begins (s : Sys) : Prop :=
  (∀ e ∈ s.log, 0 < e.block ∧ e.block ≤ s.last) ∧ (∀ t, s.through = some t → t ≤ s.last) ∧
    s.fold = none ∧ s.row = none ∧ s.todo = route ∧ s.locked = false

theorem sound {s t : Sys} {actions : List Action} (begins : Begins s)
    (h : run o s actions = some t) : Sound o t := by
  have ok : Sound o s := by
    obtain ⟨bounds, mark, fold, row, todo, locked⟩ := begins
    constructor <;> simp_all [route]
  clear begins
  induction actions generalizing s with
  | nil => cases h; exact ok
  | cons a rest ih =>
    simp only [run, List.foldlM_cons, Option.bind_eq_bind, Option.bind_eq_some_iff] at h
    obtain ⟨u, first, more⟩ := h
    exact ih more (soundStep ok first)

theorem created {s t u : Sys} {actions : List Action} (begins : Begins s)
    (h : run o s actions = some t) (last : t.todo = [.commit]) (commit : step o t (.create walked) = some u) :
    u.row = some fresh ∧ status o u.log = .opened := by
  simp only [step, last, Option.some.injEq] at commit
  cases commit
  exact ⟨rfl, (sound begins h).passed last⟩

theorem followed {s t : Sys} {actions : List Action} {r : Row} (begins : Begins s)
    (h : run o s actions = some t) (row : t.row = some r) (caughtUp : t.through = some t.last) :
    r.status = status o t.log ∧ r.terms = rentOf o t.log := by
  have ok := sound begins h
  obtain ⟨old, new, eq, late, same, terms⟩ := ok.stored r row
  have bounds := ok.bounds
  have none_new : new = [] := List.eq_nil_iff_forall_not_mem.mpr (by grind)
  rw [same, terms, eq, none_new, List.append_nil]
  exact ⟨rfl, rfl⟩

/-! ### 4. The direction of a status -/

theorem forward {since : Option Nat} (settled : Settled walked o old row)
    (reached : ahead walked o old row = false) :
    rank row.status ≤ rank (fold m later since o (old ++ new) row).status := by
  have settled := settled.resolve_left (by simp [reached])
  unfold fold
  split
  · exact Nat.le_refl _
  rename_i v h
  obtain ⟨rfl, may, _⟩ := changedIs h
  rw [(written m (closes settled may)).1]
  have up := grows o old new
  have shut := (closes settled may).1
  simp only [verdict] at shut ⊢
  simp only [differs, Bool.or_eq_false_iff] at settled
  have moved := settled.1
  cases a : row.status <;> cases b : status o old <;> cases c : status o (old ++ new) <;>
    simp_all [mayWrite, rank]

/-! ### Small cases -/

def offer : Offer := ⟨1, 7, 100, 0, 0, 0⟩
def calm : Moment := ⟨false, false⟩
def at_ (block : Nat) (kind : Kind) : Event := ⟨block, 0, block, kind⟩
def rent (block signature : Nat) : Event := at_ block (.rented signature 1 9 7)
def claim (block : Nat) : Event := at_ block (.claimed 1)
def raise (block : Nat) : Event := at_ block (.assetIndex 7 1 1)
def stored (s : Status) (start : Option Nat := none) : Row :=
  ⟨s, if s = .cancelled then some .nonce else none, start.map (·, 9, 7)⟩

-- Every step up happens. Only a rewind, here to block 40, steps down again. The rent
-- it took back may return, so the listing keeps it until the walk is past its time.
theorem rewinds :
    [([], [raise 41]), ([], [rent 41 100]), ([], [rent 41 100, claim 42]),
     ([raise 40], [rent 41 100]), ([raise 40], [rent 41 100, claim 42]),
     ([rent 40 100], [claim 41])].map (fun (old, new) =>
        let log := old ++ new
        let row := stored (status offer log) ((rentOf offer log).map (·.1))
        (status offer old, status offer log,
          [40, 41].map fun walked => (fold calm walked none offer (upTo 40 log) row).status)) =
    [(.opened, .cancelled, [.opened, .opened]), (.opened, .executed, [.executed, .opened]),
     (.opened, .claimed, [.claimed, .opened]), (.cancelled, .executed, [.executed, .cancelled]),
     (.cancelled, .claimed, [.claimed, .cancelled]),
     (.executed, .claimed, [.executed, .executed])] := by decide

-- A listing stored with a rent of block 41 that never comes. The window past it
-- touches nothing of the listing, so only the request opens it again.
theorem givenUp :
    let row := stored .executed (some 41)
    let log := [at_ 50 (.signerIndex 8 1)]
    requestAfter 40 none none offer [] row = some 41 ∧ fold calm 40 none offer [] row = row ∧
      fold calm 60 (sinceOf 60 (some 41) (some 40)) offer log row = fresh ∧
      fold calm 60 (sinceOf 60 none (some 40)) offer log row = row := by decide

-- `incremental` needs a settled listing. One stored after the event that
-- closes it stays open. One that a rewind should reopen, while another listing
-- of the asset is open, stays cancelled or ends so. A later rebuild opens it only
-- when a nonce had cancelled it.
theorem unsettled :
    let other := at_ 60 (.signerIndex 8 1)
    (fold calm 60 (some 50) offer [raise 40, other] fresh).status = .opened ∧
    (fold calm 60 none offer [raise 40, other] fresh).status = .cancelled ∧
    ∀ row ∈ [stored .cancelled, stored .executed (some 45), stored .claimed (some 45)],
      let left := fold ⟨false, true⟩ 60 none offer [] row
      left = (if row.status = .cancelled then row else ⟨.cancelled, none, none⟩) ∧
      fold calm 60 (some 50) offer [other] left = left ∧
      (fold calm 60 none offer [other] left).status =
        (if row.status = .cancelled then .opened else .cancelled) := by decide

-- A refresh of the published events alone, up to block 50, of an open listing. A
-- raised nonce is at 40, and the listing's own rent is at 60, not folded yet.
theorem publishedOnly :
    let log := [raise 40, rent 60 100]
    status offer log = .executed ∧
      (changed 0 (some 0) offer (upTo 50 log) fresh).map (fun v => (write calm v fresh).status) =
        some .cancelled ∧
      refresh calm 50 60 60 offer log fresh = fresh := by decide

-- Checked, inserted and committed with no check under the lock: the window and
-- its fold pass in between, and the listing stays open. The route refuses it,
-- or holds the window back until its commit.
theorem unguarded :
    let begin := fun todo => (⟨[], 50, some 50, none, none, todo, false⟩ : Sys)
    let walk := [.window [raise 60] 60, .read 60 false, .write calm true]
    let create := Action.create 60
    let seen := fun todo actions => (run offer (begin todo) actions).map fun s =>
      (s.todo, s.row.map Row.status, status offer s.log)
    seen [.check, .commit] ([create] ++ walk ++ [create]) =
      some ([], some .opened, .cancelled) ∧
    seen route (walk ++ [create, create]) = some ([], none, .cancelled) ∧
    seen route ([create, create] ++ walk) = none ∧
    seen route ([create, create, create] ++ walk) =
      some ([], some .cancelled, .cancelled) := by decide

end Rentals
#print axioms Rentals.incremental
#print axioms Rentals.asksAgain
#print axioms Rentals.settles
#print axioms Rentals.refreshStands
#print axioms Rentals.refreshWrites
#print axioms Rentals.created
#print axioms Rentals.followed
#print axioms Rentals.forward
#print axioms Rentals.rewinds
#print axioms Rentals.givenUp
#print axioms Rentals.unsettled
#print axioms Rentals.publishedOnly
#print axioms Rentals.unguarded
