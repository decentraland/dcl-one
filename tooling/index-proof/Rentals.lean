import Std

/-!
The status of a rental listing, as shop/src/rentals/index.rs derives it from
the logs of the Rentals contract. A listing is settled for a log when a fold
of that whole log has nothing to write for it. That compares the status only,
not the start, the tenant and the days of the rent.

* `incremental`: for a listing that was settled before a window, the fold of
  the window writes what a fold of the whole log writes. The listing is then
  settled for the whole log (`settles`).
* `refreshStands`: a refresh leaves a settled listing as it is, for every
  published block below the events that are stored but not folded.
* `refreshWrites`: a refresh that writes does so with the verdict of all events,
  and stores the status of that verdict.
* `created`: a new listing is open for the whole log when it commits.
* `followed`: once the walk has folded what it stored, a created listing has the
  status of the whole log, so no window that closes it is missed.
* `forward`: one fold of a settled listing over a log that grew keeps its status
  or moves it up in the order open, cancelled, executed, claimed. Other writers
  of the status are not covered.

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
* The unbounded query of a refresh reads the log as it is at the commit: the
  cursor is compared with the first read, under its lock.
* `step` states the locks and the snapshots that a new listing relies on. There
  the walk and one create run, no refresh and no other writer of the listing.
* The order of the verdict's branches and the comparisons with the nonces are
  tied to the code by the table of RentalCases.lean, not by a theorem.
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
structure Verdict where
  status : Status
  terms : Option (Nat × Nat × Nat) deriving DecidableEq
def termsOf (e : Event) : Option (Nat × Nat × Nat) :=
  match e.kind with
  | .rented _ _ tenant days => some (e.time, tenant, days)
  | _ => none
def verdict (o : Offer) (log : Log) : Verdict :=
  ⟨status o log, (log.find? (isRent o)).bind termsOf⟩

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

-- fn changed_verdicts for one listing. It has at most one row there:
-- `new_rent` is DISTINCT and the read of the rent has LIMIT 1.
def changed (since : Option Nat) (o : Offer) (log : Log) (row : Row) : Option Verdict :=
  if listed since o log row && touched since o log && mayWrite row (status o log)
  then some (verdict o log) else none

-- What a write finds: the listing is past its expiration, or another valid
-- listing of the asset is open or reopens first.
structure Moment where
  (expired taken : Bool)

-- fn apply_verdicts: `reopen` for an open verdict, else the closing UPDATE.
def write (m : Moment) (v : Verdict) (row : Row) : Row :=
  if v.status = .opened then
    if m.expired then
      if row.status = .cancelled then row
      else {row with status := .cancelled, reason := some .expired}
    else if m.taken then row else {row with status := .opened, reason := none}
  else if row.status = .cancelled ∧ v.status = .cancelled then row
  else
    ⟨v.status,
      if v.status ≠ .cancelled then none
      else if row.status = .opened ∧ m.expired then some .expired else some .nonce,
      v.terms.or row.terms⟩

def fold (m : Moment) (since : Option Nat) (o : Offer) (log : Log) (row : Row) : Row :=
  match changed since o log row with
  | none => row
  | some v => write m v row

def Settled (o : Offer) (log : Log) (row : Row) : Prop := mayWrite row (status o log) = false

/-! ### A log that grows -/

variable {m : Moment} {o : Offer} {old new log : Log} {row : Row} {since published : Nat}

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

-- Events that do not touch the listing leave its status as it was.
theorem quiet (h : ∀ e ∈ new, touches o e = false) : status o (old ++ new) = status o old := by
  have no : ∀ e ∈ new, isRent o e = false ∧ raises o e = false ∧ ∀ r, claims o r e = false := by
    intro e mem
    have := h e mem
    cases k : e.kind <;> simp_all [touches, isRent, raises, claims]
  have rent : new.find? (isRent o) = none := by simp +contextual [no]
  have raise : new.any (raises o) = false := by simp +contextual [no]
  have claim : ∀ r, new.any (claims o r) = false := by simp +contextual [no]
  simp [status, List.find?_append, List.any_append, rent, raise, claim]

/-! ### 1. The fold of a window and the fold of the whole log -/

theorem sameVerdict (late : ∀ e ∈ new, since < e.block) (settled : Settled o old row) :
    changed (some since) o (old ++ new) row = changed none o (old ++ new) row := by
  have up := grows o old new
  unfold Settled at settled
  by_cases may : mayWrite row (status o (old ++ new)) = true
  case neg => simp [changed, may]
  have touch : touched (some since) o (old ++ new) = true := by
    refine Classical.byContradiction fun untouched => ?_
    simp only [touched, Option.all_some, Bool.not_eq_true, List.any_eq_false] at untouched
    rw [quiet fun e mem => by simpa [late e mem] using untouched e (by simp [mem]), settled] at may
    contradiction
  have list : listed (some since) o (old ++ new) row = true := by
    cases st : row.status with
    | opened | executed => simp [listed, st]
    | claimed =>
      cases a : status o old <;> cases b : status o (old ++ new) <;> simp_all [mayWrite, rank]
    | cancelled =>
      have ends : ¬2 ≤ rank (status o old) ∧ 2 ≤ rank (status o (old ++ new)) := by
        cases a : status o old <;> cases b : status o (old ++ new) <;> simp_all [mayWrite, rank]
      rw [rented, rented] at ends
      obtain ⟨low, e, mem, own⟩ := ends
      have mem : e ∈ new := (List.mem_append.mp mem).resolve_left fun m => low ⟨e, m, own⟩
      simp only [listed, st, List.any_eq_true]
      refine ⟨e, by simp [mem], ?_⟩
      cases k : e.kind <;> simp_all [isRent]
  rw [changed, list, touch]
  rfl

theorem incremental (late : ∀ e ∈ new, since < e.block) (settled : Settled o old row) :
    fold m (some since) o (old ++ new) row = fold m none o (old ++ new) row := by
  rw [fold, sameVerdict late settled, fold]

theorem changedStatus {since : Option Nat} {v : Verdict} (h : changed since o log row = some v) :
    v = verdict o log ∧ mayWrite row (status o log) = true := by
  unfold changed at h
  split at h <;> simp_all

theorem unchanged : changed none o log row = none ↔ Settled o log row := by
  simp [changed, listed, touched, Settled]

-- A log that grew gives no open verdict, so nothing reopens.
theorem stays (settled : Settled o old row) (may : mayWrite row (status o (old ++ new)) = true) :
    (verdict o (old ++ new)).status ≠ .opened := by
  have up := grows o old new
  unfold Settled at settled
  cases a : status o old <;> cases b : status o (old ++ new) <;> simp_all [rank, verdict]

theorem written (m : Moment) (row : Row) {v : Verdict} (closing : v.status ≠ .opened) :
    (write m v row).status = v.status := by
  simp only [write, closing, ite_false]
  split <;> simp_all

theorem settles (m : Moment) (settled : Settled o old row) :
    Settled o (old ++ new) (fold m none o (old ++ new) row) := by
  unfold fold
  split
  · exact unchanged.mp (by assumption)
  · rename_i v h
    obtain ⟨rfl, may⟩ := changedStatus h
    rw [Settled, mayWrite, written m row (stays settled may)]
    simp [verdict]

theorem agrees (same : row.status = status o old) : Settled o old row := by
  simp [Settled, mayWrite, same]

theorem follows (m : Moment) (same : row.status = status o old) :
    (fold m none o (old ++ new) row).status = status o (old ++ new) := by
  unfold fold
  split
  · have done := unchanged.mp (by assumption)
    have up := grows o old new
    rw [← same] at up
    revert up done
    unfold Settled mayWrite
    generalize status o (old ++ new) = b
    cases row.status <;> cases b <;> simp [rank]
  · rename_i v h
    obtain ⟨rfl, may⟩ := changedStatus h
    exact written m row (stays (agrees same) may)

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

-- fn fold_listing under its locks. `first` is the log of the query bounded by
-- the published block, `second` the log of the unbounded one. A write that
-- changes no row is rolled back.
def refresh (m : Moment) (published : Nat) (o : Offer) (first second : Log) (row : Row) : Row :=
  match changed (some 0) o (upTo published first) row with
  | none => row
  | some v =>
    if changed (some 0) o second row = some v ∧
        (v.status = .opened → m.expired = false ∧ m.taken = false)
    then write m v row else row

-- `old` is folded. `new` and `more` are the windows that each query also saw.
theorem refreshStands {more : Log} (ordered : old.Pairwise (·.block ≤ ·.block))
    (late : ∀ e ∈ new, published < e.block) (settled : Settled o old row) :
    refresh m published o (old ++ new) (old ++ more) row = row := by
  unfold refresh
  split
  · rfl
  rename_i v first
  refine ite_eq_right fun ⟨second, _⟩ => ?_
  have none_new : upTo published new = [] := List.filter_eq_nil_iff.mpr (by grind)
  rw [upTo, List.filter_append, ← upTo, ← upTo, none_new, List.append_nil] at first
  obtain ⟨e, may⟩ := changedStatus first
  have same : status o (upTo published old) = status o (old ++ more) :=
    congrArg Verdict.status (e.symm.trans (changedStatus second).1)
  obtain ⟨rest, eq⟩ := cut published ordered
  have low := grows o (upTo published old) rest
  have high := grows o old more
  rw [← eq] at low
  rw [← same] at high
  have ends : ∀ a b, rank a ≤ rank b → rank b ≤ rank a → b = a := by
    intro a b; cases a <;> cases b <;> simp [rank]
  rw [← ends _ _ low high, settled] at may
  contradiction

theorem refreshWrites {first second : Log} (wrote : refresh m published o first second row ≠ row) :
    refresh m published o first second row = write m (verdict o second) row ∧
      (refresh m published o first second row).status = status o second := by
  unfold refresh at *
  split at wrote <;> try contradiction
  split at wrote <;> try contradiction
  rename_i both
  obtain ⟨rfl, _⟩ := changedStatus both.1
  rw [ite_eq_left both]
  refine ⟨rfl, ?_⟩
  by_cases opened : (verdict o second).status = .opened
  · rw [show status o second = .opened from opened]
    simp [write, opened, both.2 opened]
  · exact written m row opened

/-! ### 3. A new listing beside the walk -/

def fresh : Row := ⟨.opened, none, none⟩
-- fn already_closed.
def alreadyClosed (o : Offer) (log : Log) : Bool := (changed (some 0) o log fresh).isSome

theorem closedIff (positive : ∀ e ∈ log, 0 < e.block) :
    alreadyClosed o log = false ↔ status o log = .opened := by
  have := sameVerdict (o := o) (old := []) (row := fresh) positive rfl
  rw [List.nil_append] at this
  rw [alreadyClosed, this]
  cases h : status o log <;> simp [changed, listed, touched, mayWrite, fresh, h]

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
  | window (es : Log) (next : Nat) | read | write (m : Moment) (marked : Bool) | stop | create

-- Each action is one READ COMMITTED statement when it takes its snapshot, or
-- one commit. The writers are the walk and one create:
-- * a window's events and last_block commit together. Its UPDATE of the cursor
--   waits while a create holds that row FOR SHARE, so the row must exist;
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
  | .read =>
    if s.fold = none then some {s with fold := some (s.row.bind (changed s.through o s.log))}
    else none
  | .write m marked => s.fold.map fun v => {s with
      row := s.row.map fun r => (v.map (write m · r)).getD r
      through := if marked then some s.last else s.through
      fold := none}
  | .stop => some {s with fold := none}
  | .create => match s.todo with
    | [] => none
    | .lock :: rest => some {s with todo := rest, locked := true}
    | .check :: rest =>
      if alreadyClosed o s.log then some {s with todo := [], locked := false}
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
    (∀ t, s.through = some t → ∀ e ∈ new, t < e.block) ∧ r.status = status o old
  reading : ∀ v, s.fold = some v → v = s.row.bind (changed none o s.log)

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
  case read =>
    obtain ⟨_, rfl⟩ := h
    refine ⟨bounds, mark, place, unseen, passed, stored, fun v hv => ?_⟩
    cases hv
    cases hr : s.row <;> cases ht : s.through <;> try rfl
    obtain ⟨old, new, eq, late, settled⟩ := stored _ hr
    simpa [eq] using sameVerdict (late _ ht) (agrees settled)
  case write m marked =>
    obtain ⟨v, hv, rfl⟩ := h
    refine ⟨bounds, by cases marked <;> simp_all, place, fun c => by simp [unseen c], passed,
      fun q hq => ⟨s.log, [], by simp, by simp, ?_⟩, by simp⟩
    obtain ⟨r, hr, rfl⟩ := Option.map_eq_some_iff.mp hq
    obtain ⟨old, new, eq, _, settled⟩ := stored r hr
    have done := follows (new := new) m settled
    rw [← eq, fold] at done
    rw [reading v hv, hr]
    cases c : changed none o s.log r <;> simpa [c] using done
  case stop =>
    cases h
    exact ⟨bounds, mark, place, unseen, passed, stored, by simp⟩
  case create =>
    have closing := closedIff (o := o) fun e m => (bounds e m).1
    simp only [route, List.mem_cons, Prod.mk.injEq, List.not_mem_nil, or_false] at place
    rcases place with ⟨a, b⟩ | ⟨a, b⟩ | ⟨a, b⟩ | ⟨a, b⟩ <;> simp only [a] at h
    case inr.inr.inl =>
      cases h
      have free : fresh.status = status o s.log := (passed a).symm
      refine ⟨bounds, mark, by simp, by simp, by simp, fun r hr => ?_, fun v hv => ?_⟩
      · cases hr
        exact ⟨s.log, [], by simp, by simp, free⟩
      · rw [reading v hv, unseen (by simp [a])]
        exact (unchanged.mpr (agrees free)).symm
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
    (h : run o s actions = some t) (last : t.todo = [.commit]) (commit : step o t .create = some u) :
    u.row = some fresh ∧ status o u.log = .opened := by
  simp only [step, last, Option.some.injEq] at commit
  cases commit
  exact ⟨rfl, (sound begins h).passed last⟩

theorem followed {s t : Sys} {actions : List Action} {r : Row} (begins : Begins s)
    (h : run o s actions = some t) (row : t.row = some r) (caughtUp : t.through = some t.last) :
    r.status = status o t.log := by
  have ok := sound begins h
  obtain ⟨old, new, eq, late, same⟩ := ok.stored r row
  have bounds := ok.bounds
  have none_new : new = [] := List.eq_nil_iff_forall_not_mem.mpr (by grind)
  rw [same, eq, none_new, List.append_nil]

/-! ### 4. The direction of a status -/

theorem forward {since : Option Nat} (settled : Settled o old row) :
    rank row.status ≤ rank (fold m since o (old ++ new) row).status := by
  unfold fold
  split
  · exact Nat.le_refl _
  rename_i v h
  obtain ⟨rfl, may⟩ := changedStatus h
  rw [written m row (stays settled may)]
  have up := grows o old new
  simp only [verdict]
  cases a : row.status <;> cases b : status o old <;> cases c : status o (old ++ new) <;>
    simp_all [Settled, mayWrite, rank]

/-! ### Small cases -/

def offer : Offer := ⟨1, 7, 100, 0, 0, 0⟩
def calm : Moment := ⟨false, false⟩
def at_ (block : Nat) (kind : Kind) : Event := ⟨block, 0, block, kind⟩
def rent (block signature : Nat) : Event := at_ block (.rented signature 1 9 7)
def claim (block : Nat) : Event := at_ block (.claimed 1)
def raise (block : Nat) : Event := at_ block (.assetIndex 7 1 1)
def stored (s : Status) : Row := ⟨s, if s = .cancelled then some .nonce else none, none⟩

-- Every step up happens. Only a rewind, here to block 40, steps down again.
theorem rewinds :
    [([], [raise 41]), ([], [rent 41 100]), ([], [rent 41 100, claim 42]),
     ([raise 40], [rent 41 100]), ([raise 40], [rent 41 100, claim 42]),
     ([rent 40 100], [claim 41])].map (fun (old, new) =>
        (status offer old, status offer (old ++ new),
          (fold calm none offer (upTo 40 (old ++ new)) (stored (status offer (old ++ new)))).status)) =
    [(.opened, .cancelled, .opened), (.opened, .executed, .opened), (.opened, .claimed, .opened),
     (.cancelled, .executed, .cancelled), (.cancelled, .claimed, .cancelled),
     (.executed, .claimed, .executed)] := by decide

-- `incremental` needs a settled listing. One stored after the event that
-- closes it stays open. One that a rewind should reopen, while another listing
-- of the asset is open, stays cancelled, executed or claimed.
theorem unsettled :
    let other := at_ 60 (.signerIndex 8 1)
    (fold calm (some 50) offer [raise 40, other] fresh).status = .opened ∧
    (fold calm none offer [raise 40, other] fresh).status = .cancelled ∧
    ∀ s ∈ [Status.cancelled, .executed, .claimed],
      fold ⟨false, true⟩ none offer [] (stored s) = stored s ∧
      fold calm (some 50) offer [other] (stored s) = stored s ∧
      (fold calm none offer [other] (stored s)).status = .opened := by decide

-- A refresh of the published events alone, up to block 50. The listing's own
-- rent is at 60 and another rent, or a raised nonce, at 40.
theorem publishedOnly :
    let old := fun log => ((changed (some 0) offer (upTo 50 log) (stored .executed)).map
      fun v => (write calm v (stored .executed)).status)
    ∀ e ∈ [(rent 40 200, Status.opened), (raise 40, .cancelled)],
      status offer [e.1, rent 60 100] = .executed ∧ old [e.1, rent 60 100] = some e.2 ∧
      refresh calm 50 offer [e.1, rent 60 100] [e.1, rent 60 100] (stored .executed) =
        stored .executed := by decide

-- Checked, inserted and committed with no check under the lock: the window and
-- its fold pass in between, and the listing stays open. The route refuses it,
-- or holds the window back until its commit.
theorem unguarded :
    let begin := fun todo => (⟨[], 50, some 50, none, none, todo, false⟩ : Sys)
    let walk := [.window [raise 60] 60, .read, .write calm true]
    let seen := fun todo actions => (run offer (begin todo) actions).map fun s =>
      (s.todo, s.row.map Row.status, status offer s.log)
    seen [.check, .commit] ([.create] ++ walk ++ [.create]) =
      some ([], some .opened, .cancelled) ∧
    seen route (walk ++ [.create, .create]) = some ([], none, .cancelled) ∧
    seen route ([.create, .create] ++ walk) = none ∧
    seen route ([.create, .create, .create] ++ walk) =
      some ([], some .cancelled, .cancelled) := by decide

end Rentals
#print axioms Rentals.incremental
#print axioms Rentals.settles
#print axioms Rentals.refreshStands
#print axioms Rentals.refreshWrites
#print axioms Rentals.created
#print axioms Rentals.followed
#print axioms Rentals.forward
#print axioms Rentals.rewinds
#print axioms Rentals.unsettled
#print axioms Rentals.publishedOnly
#print axioms Rentals.unguarded
