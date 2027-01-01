import Ingestion
import Protocol

/-!
LAND rights: who owns a parcel or an estate, who may operate it, and which estate holds it.
- everyFold: in every state the indexer can reach, the next fold, incremental or full, writes
  the rows of a full fold into empty tables, which are the registries' rule (`act`) applied to
  the stored events one by one.
- reorgExact: after a rewind to a common block, the ranges read from the new branch and a fold
  give the rights of a clean replay of that branch.
- omissionRefused, nothingLost: a range whose answer leaves out a stored event of the chain
  commits nothing, so a replay that no rewind interrupts loses none.
- reread, neverBack: every event of the blocks such a replay has read is the chain's in position
  and content (not compared: time, sender, transaction), so if every stored event outside those
  blocks is too, a token's owner is the receiver of a transfer of the chain at or after every
  one that the log held as the chain has it.
- onlyUnstored: an accepted range can lack only an event that the log did not hold as the chain
  has it, so that the endpoint answers those is an assumption.
- repairRights, repairFills: the repair of transfer parties changes no right, and takes a
  missing sender or transaction, both of them, from the same transfer at the same position. That
  no transfer of its window stays without them is the commit rule (`Fills`), not a result.

Waiting for #6253: what a range that is read again checks and replaces (`checked` to `taken`).

It models indexer.rs of services/catalyst/land-authz/src for one network and one pair of
registries, with one writer at a time. An event is a row of authz_event, or an estate document
of estate_data_event, which no fold reads. The log holds it as the chain has it (Genuine) if
position, content and sender agree; the sender may also be missing. Addresses, ids and hashes
are numbers, and 0 is the zero address. The rows have the owner, operator, update_operator,
is_approved, estate_token_id and updated_block/updated_log columns. Left out: x/y, minted_*,
estate_size, updated_time* and the timestamp repair. The assumptions about an endpoint are
hypotheses:
- reorgExact: the log up to the common block and the answers are complete for the new branch.
- the replay (Honest): the logs it answers are the chain's, a header it answers has the bloom of
  its block, and a block that it answers whole has every log that the walk reads. The indexer
  checks the whole block against that bloom, and of the headers only the hash of a range's last.
-/
namespace Land
open Market

inductive Registry where | land | estate deriving DecidableEq
inductive Scope where | manager | all deriving DecidableEq

-- token_address, kind, token_id, estate_id, account, operator and approved.
inductive Body where
  | transfer (registry : Registry) (token to : Nat)
  | approval (registry : Registry) (token owner operator : Nat)
  | updateOperator (registry : Registry) (token operator : Nat)
  | grant (registry : Registry) (scope : Scope) (account operator : Nat) (approved : Bool)
  | addLand (registry : Registry) (estate land : Nat)
  | removeLand (registry : Registry) (estate land to : Nat)
  | document (estate data : Nat)
  deriving DecidableEq

-- log_index is a nonnegative i32. A Row's height is its block_number.
structure Fact where
  index : Fin 2147483648
  body : Body
  time : Nat := 0
  sender : Option Nat := none
  hash : Option Nat := none
  deriving DecidableEq

abbrev Event := Row Fact
abbrev Log := List Event
abbrev At := Nat × Nat

def pos (e : Event) := Ingestion.pos ⟨e.height, e.value.index, 0⟩
def spot (e : Event) : At := (e.height, e.value.index)

-- The primary key (block_number, log_index), in the order every leg reads.
def Sorted (log : Log) := log.Pairwise (pos · < pos ·)
instance (log : Log) : Decidable (Sorted log) := by unfold Sorted; infer_instance

-- What a fold reads of an event: not its time, sender or transaction.
def bare (e : Event) : Event := ⟨e.height, {index := e.value.index, body := e.value.body}⟩
def facts (log : Log) : Log := log.map bare

theorem bareEq {a b : Event} : bare a = bare b ↔ pos a = pos b ∧ a.value.body = b.value.body := by
  have := a.value.index.isLt
  have := b.value.index.isLt
  simp only [bare, Row.mk.injEq, Fact.mk.injEq, and_true, pos, Ingestion.pos, Fin.ext_iff, ← and_assoc]
  exact and_congr_left fun _ => by omega

theorem level {a b : Event} (h : pos a = pos b) : a.height = b.height := by
  have := a.value.index.isLt
  have := b.value.index.isLt
  simp only [pos, Ingestion.pos] at h
  omega

/-! ## The rights tables and their fold -/

-- The primary keys of token_right, account_right and estate_land.
inductive Key where
  | token (registry : Registry) (token : Nat)
  | account (registry : Registry) (scope : Scope) (account operator : Nat)
  | member (land : Nat)
  deriving DecidableEq

-- The row an event decides. Only the Estate registry's membership counts.
def key : Body → Option Key
  | .transfer r t _ | .approval r t _ _ | .updateOperator r t _ => some (.token r t)
  | .grant r s a o _ => some (.account r s a o)
  | .addLand r _ l | .removeLand r _ l _ => if r = .estate then some (.member l) else none
  | .document .. => none

inductive Right where
  | token (owner operator updater : Option Nat) (updated : At)
  | account (approved : Bool) (updated : At)
  | member (estate : Nat) (updated : At)
  deriving DecidableEq

def legs : Option Right → Option Nat × Option Nat × Option Nat
  | some (.token owner operator updater _) => (owner, operator, updater)
  | _ => (none, none, none)

-- The registries' rule, one event at a time. A transfer clears both operators,
-- and one to the zero address leaves no owner. An operator set to the zero
-- address stays, as a cleared leg. Only the Estate registry moves a member.
def act (old : Option Right) (e : Event) : Option Right :=
  let (owner, operator, updater) := legs old
  match e.value.body with
  | .transfer _ _ to => some (.token (if to = 0 then none else some to) none none (spot e))
  | .approval _ _ _ op => some (.token owner (some op) updater (spot e))
  | .updateOperator _ _ op => some (.token owner operator (some op) (spot e))
  | .grant _ _ _ _ approved => some (.account approved (spot e))
  | .addLand registry estate _ => if registry = .estate then some (.member estate (spot e)) else old
  | .removeLand registry .. => if registry = .estate then none else old
  | .document .. => old

def keyed (k : Key) (e : Event) : Bool := key e.value.body = some k
def one (k : Key) (old : Option Right) (e : Event) := if keyed k e then act old e else old
def replay (k : Key) (log : Log) : Option Right := log.foldl (one k) none

-- The legs of FOLD_TOKEN_SQL, FOLD_ACCOUNT_SQL and FOLD_ESTATE_SQL: each is a
-- DISTINCT ON over its key's events of some kinds, newest first.
def leg (k : Key) (read : Body → Option β) (f : Fact) : Option (β × Nat) :=
  if key f.body = some k then (read f.body).map (·, f.index) else none

-- NULLIF(owner, zero address)
def nonzero (a : Nat) : Option Nat := if a = 0 then none else some a
def ownerOf : Body → Option (Option Nat)
  | .transfer _ _ to => some (nonzero to) | _ => none
def operatorOf : Body → Option (Option Nat)
  | .transfer .. => some none | .approval _ _ _ op => some (some op) | _ => none
def updaterOf : Body → Option (Option Nat)
  | .transfer .. => some none | .updateOperator _ _ op => some (some op) | _ => none
def approvedOf : Body → Option Bool
  | .grant _ _ _ _ approved => some approved | _ => none
def memberOf : Body → Option (Option Nat)
  | .addLand _ estate _ => some (some estate) | .removeLand .. => some none | _ => none

def query (k : Key) (log : Log) : Option Right :=
  let last {β} (read : Body → Option β) := descending (leg k read) log
  match k with
  | .token .. => (last some).map fun row =>
      .token ((last ownerOf).bind (·.value.1)) ((last operatorOf).bind (·.value.1))
        ((last updaterOf).bind (·.value.1)) (row.height, row.value.2)
  | .account .. => (last approvedOf).map fun row => .account row.value.1 (row.height, row.value.2)
  | .member _ => (last memberOf).bind fun row => row.value.1.map (.member · (row.height, row.value.2))

theorem queryReplay (k : Key) (log : Log) : query k log = replay k log := by
  suffices h : query k log = replay k log ∧ (latest (leg k some) log = none →
      ∀ β (read : Body → Option β), latest (leg k read) log = none) from h.1
  unfold query
  simp only [lookup]
  rw [← List.reverse_reverse log]
  generalize log.reverse = rev
  induction rev with
  | nil => cases k <;> simp [latest, replay]
  | cons e es ih =>
    have snoc : ∀ β (read : Fact → Option β), latest read (es.reverse ++ [e]) =
        applyRow read (latest read es.reverse) e := by simp [latest]
    have step : replay k (es.reverse ++ [e]) = one k (replay k es.reverse) e := by simp [replay]
    rw [List.reverse_cons, step, ← ih.1]
    simp only [snoc]
    have quiet := ih.2
    clear ih step snoc
    by_cases hk : key e.value.body = some k
    · refine ⟨?_, by simp [applyRow, leg, hk]⟩
      cases k <;> cases hl : latest (leg _ some) es.reverse <;> cases hb : e.value.body <;>
        simp_all [one, keyed, act, applyRow, leg, ownerOf, operatorOf, updaterOf, approvedOf,
          memberOf, legs, spot, key, nonzero]
    · simp_all [one, keyed, applyRow, leg]

theorem silent {k : Key} {log : Log} (no : ∀ e ∈ log, keyed k e = false) : replay k log = none := by
  unfold replay
  induction log with
  | nil => rfl
  | cons e es ih => simp_all [one]

theorem sameRights (k : Key) {a b : Log} (sa : Sorted a) (sb : Sorted b)
    (same : ∀ x, keyed k x = true → (x ∈ facts a ↔ x ∈ facts b)) : replay k a = replay k b := by
  have cut : ∀ log, replay k log = replay k ((facts log).filter (keyed k)) := by
    intro log
    unfold replay facts
    generalize none = old
    induction log generalizing old with
    | nil => rfl
    | cons e es ih =>
      have : keyed k (bare e) = keyed k e := rfl
      cases h : keyed k e <;> simp [this, h, one, ← ih] <;> rfl
  rw [cut a, cut b]
  congr 1
  have order : ∀ {log}, Sorted log → Sorted (facts log) := fun h => List.pairwise_map.mpr h
  apply Protocol.normalized pos _ _ ((order sa).filter _) ((order sb).filter _)
  intro x
  simp only [List.mem_filter]
  exact ⟨fun ⟨h, hk⟩ => ⟨(same x hk).mp h, hk⟩, fun ⟨h, hk⟩ => ⟨(same x hk).mpr h, hk⟩⟩

abbrev Rows := Key → Option Right

-- since = NULL is the rebuild, bound as -1.
def past (since : Option Nat) (e : Event) : Bool := since.all (· < e.height)

-- fold_in_tx: the keys an event past `since` touched are read again whole.
-- Every other row stays, even one whose events are gone.
def fold (since : Option Nat) (rows : Rows) (log : Log) : Rows := fun k =>
  if log.any fun e => keyed k e && past since e then query k log else rows k

-- The rows are right for every key that the next fold leaves alone.
def Fresh (since : Option Nat) (rows : Rows) (log : Log) :=
  ∀ k, (∀ e ∈ log, keyed k e = true → past since e = false) → rows k = replay k log

theorem foldExact {since : Option Nat} {rows : Rows} {log : Log} (fresh : Fresh since rows log) :
    fold since rows log = fun k => replay k log := by
  funext k
  unfold fold
  split
  · exact queryReplay k log
  · exact fresh k (by simp_all)

/-! ## One range of the walk -/

def place (e : Event) : Log → Log
  | [] => [e]
  | x :: xs => if pos e < pos x then e :: x :: xs else x :: place e xs

-- INSERT ... ON CONFLICT (block_number, log_index) DO NOTHING
def insert (log answer : Log) : Log :=
  (answer.filter fun u => !log.any (pos · == pos u)).foldr place log

theorem memPlace (e x : Event) (log : Log) : x ∈ place e log ↔ x = e ∨ x ∈ log := by
  induction log <;> grind [place]

theorem inserted {log answer : Log} (sorted : Sorted log) (ordered : Sorted answer) :
    Sorted (insert log answer) ∧ ∀ x, x ∈ insert log answer ↔
      x ∈ log ∨ x ∈ answer ∧ ∀ y ∈ log, pos y ≠ pos x := by
  have placed : ∀ e log, Sorted log → (∀ y ∈ log, pos y ≠ pos e) → Sorted (place e log) := by
    intro e log
    induction log <;> simp only [Sorted, List.pairwise_cons] at * <;>
      grind [place, memPlace, List.pairwise_cons]
  induction answer with
  | nil => simp [insert, sorted]
  | cons u us ih =>
    obtain ⟨head, tail⟩ := List.pairwise_cons.mp ordered
    obtain ⟨a, b⟩ := ih tail
    cases h : log.any (pos · == pos u)
    · rw [show insert log (u :: us) = place u (insert log us) by simp [insert, h]]
      exact ⟨placed _ _ a (by grind), by grind [memPlace]⟩
    · rw [show insert log (u :: us) = insert log us by simp [insert, h]]
      exact ⟨a, by grind⟩

theorem unique {log : Log} (sorted : Sorted log) {a b : Event} (ha : a ∈ log) (hb : b ∈ log)
    (h : pos a = pos b) : a = b := by
  induction log with
  | nil => contradiction
  | cons x xs ih => simp only [Sorted, List.pairwise_cons] at ih sorted; grind

-- What may_hold_walked_log looks for in a header's logsBloom: a registry and a
-- walked signature (kind_topics: a transfer has any of three, a document any of two).
inductive Item where
  | registry (r : Registry) | signature (kind : Fin 8)
  deriving DecidableEq

def items (e : Event) : List Item :=
  let (r, kind) : Registry × Fin 8 := match e.value.body with
    | .transfer r .. => (r, 0)
    | .approval r .. => (r, 1)
    | .updateOperator r .. => (r, 2)
    | .grant r .manager .. => (r, 3)
    | .grant r .all .. => (r, 4)
    | .addLand r .. => (r, 5)
    | .removeLand r .. => (r, 6)
    | .document .. => (.estate, 7)
  [.registry r, .signature kind]

def mayHold (bloom : Item → Bool) : Bool :=
  (bloom (.registry .land) || bloom (.registry .estate)) &&
    (List.finRange 8).any fun kind => bloom (.signature kind)

-- What is read of a block with an unanswered event: the bloom of its header, and
-- its logs that the walk reads, none when whole_block does not take the answer
-- for all of them.
structure Block where
  bloom : Item → Bool
  logs : Option Log

-- One answered range: its last block, the blocks read for it (none without a
-- header that holds the answered logs) and the decoded logs.
structure Range where
  upto : Nat
  blocks : Nat → Option Block
  answer : Log

-- authz_event with estate_data_event, the rights tables, last_block and folded_block.
structure State where
  log : Log
  rows : Rows
  last : Nat
  folded : Option Nat

def inside (s : State) (r : Range) (e : Event) : Bool := s.last < e.height && e.height ≤ r.upto

-- check_unanswered: a stored event of the range has a log at its position. If not,
-- its block holds no walked log, or the answer has every one of that block.
def checked (s : State) (r : Range) (e : Event) : Bool :=
  !inside s r e || r.answer.any (pos · == pos e) || (r.blocks e.height).any fun b =>
    !mayHold b.bloom || b.logs.any fun all => all.all fun l => r.answer.any (pos · == pos l)

-- drop_unanswered's comparison. A transaction either side lacks, or a sender
-- the stored row lacks, is no difference.
def same (u e : Event) : Bool :=
  pos u == pos e && u.value.body == e.value.body && u.value.time == e.value.time &&
    (u.value.hash.isNone || e.value.hash.isNone || u.value.hash == e.value.hash) &&
    (e.value.sender.isNone || u.value.sender == e.value.sender)

def stale (s : State) (r : Range) (e : Event) : Bool := inside s r e && !r.answer.any (same · e)

-- delete_events_sql: the row of every key a deleted event has goes too.
def erase (gone : Log) (rows : Rows) : Rows := fun k => if gone.any (keyed k) then none else rows k

-- sync_range commits when the answer is in the range and in strict order and
-- every stored event is checked. Otherwise nothing is written.
def Fits (s : State) (r : Range) : Prop :=
  s.last < r.upto ∧ (∀ u ∈ r.answer, inside s r u) ∧ Sorted r.answer ∧ ∀ e ∈ s.log, checked s r e
instance (s : State) (r : Range) : Decidable (Fits s r) := by unfold Fits; infer_instance

def taken (s : State) (r : Range) : State where
  log := insert (s.log.filter (!stale s r ·)) r.answer
  rows := erase (s.log.filter (stale s r)) s.rows
  last := r.upto
  folded := if s.log.any (stale s r) then none else s.folded

-- rewind_reorg, to the checkpoint or to the block before the start block
def reorg (s : State) (to : Nat) : State :=
  ⟨rewind to s.log, erase (s.log.filter (to < ·.height)) s.rows, to, none⟩

-- begin_replay on the same registries. It deletes nothing.
def begin (s : State) (before : Nat) : State := {s with last := min s.last before, folded := none}

-- fold_in_tx, and mark_folded when the pass publishes
def folding (s : State) (publish : Bool) : State :=
  {s with rows := fold s.folded s.rows s.log, folded := if publish then some s.last else s.folded}

-- The stored range becomes the answer. Nothing is assumed of the answer.
theorem accepted {s : State} {r : Range} (sorted : Sorted s.log) (fits : Fits s r) (x : Event) :
    x ∈ facts (taken s r).log ↔ (x ∈ facts s.log ∧ inside s r x = false) ∨ x ∈ facts r.answer := by
  obtain ⟨_, within, ordered, _⟩ := fits
  have mem : ∀ e, e ∈ (taken s r).log ↔ e ∈ s.log ∧ stale s r e = false ∨
      e ∈ r.answer ∧ ∀ y ∈ s.log, stale s r y = false → pos y ≠ pos e := fun e => by
    simpa [taken] using (inserted (sorted.filter (!stale s r ·)) ordered).2 e
  have kept : ∀ e, stale s r e = false ↔ inside s r e = false ∨ ∃ u ∈ r.answer, same u e = true := by
    intro e; cases h : inside s r e <;> simp [stale, h]
  have like : ∀ u e, same u e = true → bare u = bare e := by
    intro u e h; simp only [same, Bool.and_eq_true, beq_iff_eq] at h; exact bareEq.mpr h.1.1.1
  have at_ : ∀ a b, pos a = pos b → inside s r a = inside s r b := fun a b h => by
    simp [inside, level h]
  have bared : ∀ e, inside s r (bare e) = inside s r e := fun _ => rfl
  simp only [facts, List.mem_map]
  constructor
  · grind
  · rintro (⟨⟨e, he, rfl⟩, h⟩ | ⟨u, hu, rfl⟩)
    · exact ⟨e, by grind⟩
    · by_cases free : ∃ y ∈ s.log, stale s r y = false ∧ pos y = pos u
      · obtain ⟨y, hy, hs, eq⟩ := free
        obtain ⟨v, hv, h⟩ := ((kept y).mp hs).resolve_left (by simp [at_ y u eq, within u hu])
        have b := like v y h
        exact ⟨y, by grind, by rw [← b, unique ordered hv hu ((bareEq.mp b).1.trans eq)]⟩
      · exact ⟨u, by grind⟩

/-! ## Repair of transfer parties -/

def due (e : Event) : Bool :=
  (ownerOf e.value.body).isSome && (e.value.sender.isNone || e.value.hash.isNone)

-- The UPDATE of repair_transfer_parties: a due row takes both values from the
-- log at its position with its registry, token and receiver.
def fill (read : Log) (e : Event) : Event :=
  match read.find? fun u => due e && pos u == pos e && u.value.body == e.value.body &&
      u.value.sender.isSome && u.value.hash.isSome with
  | some u => ⟨e.height, {e.value with sender := u.value.sender, hash := u.value.hash}⟩
  | none => e

def repaired (s : State) (read : Log) : State := {s with log := s.log.map (fill read)}

-- A row still due in the window rolls the transaction back.
def Fills (s : State) (first reached : Nat) (read : Log) : Prop :=
  ∀ e ∈ (repaired s read).log, first ≤ e.height → e.height ≤ reached → due e = false

theorem fillBare (read : Log) (e : Event) : bare (fill read e) = bare e := by
  unfold fill; split <;> rfl

-- The repair changes no fact, so no row and no right of any fold.
theorem repairRights (s : State) (read : Log) : (repaired s read).rows = s.rows ∧
    facts (repaired s read).log = facts s.log ∧
    ∀ k, replay k (repaired s read).log = replay k s.log := by
  have same_ : facts (repaired s read).log = facts s.log := by simp [facts, repaired, fillBare]
  refine ⟨rfl, same_, fun k => ?_⟩
  have cut : ∀ log, replay k log = replay k (facts log) := fun log => by
    unfold replay facts; rw [List.foldl_map]; rfl
  rw [cut, same_, ← cut]

-- The commit rule (Fills) leaves no due row in the window. A row that had both values is as it
-- was, and any other has both from the log at its position with its registry,
-- token and receiver, or is outside the window and unchanged.
theorem repairFills {s : State} {first reached : Nat} {read : Log} (fills : Fills s first reached read) :
    ∀ e ∈ s.log, (first ≤ e.height → e.height ≤ reached → due (fill read e) = false) ∧
      (due e = false → fill read e = e) ∧ (fill read e = e ∨ ∃ u ∈ read, bare u = bare e ∧
        (fill read e).value.sender = u.value.sender ∧ (fill read e).value.hash = u.value.hash) := by
  intro e he
  have height : (fill read e).height = e.height := congrArg (·.height) (fillBare read e)
  refine ⟨fun lo hi => fills _ (List.mem_map.mpr ⟨e, he, rfl⟩) (height ▸ lo) (height ▸ hi),
    fun h => by simp [fill, h, List.find?_eq_none.mpr], ?_⟩
  unfold fill
  split
  · rename_i u hu
    have := List.find?_some hu
    simp only [Bool.and_eq_true, beq_iff_eq] at this
    exact .inr ⟨u, List.mem_of_find?_eq_some hu, bareEq.mpr ⟨this.1.1.1.2, this.1.1.2⟩, rfl, rfl⟩
  · exact .inl rfl

/-! ## Every state the pass can reach -/

-- One committed transaction at a time, by the pass that holds the job's lease.
inductive Reachable (start : Nat) : State → Prop
  | empty : Reachable start ⟨[], fun _ => none, start, none⟩
  | range {s} (r : Range) : Reachable start s → Fits s r → Reachable start (taken s r)
  | reorg {s} (to : Nat) : Reachable start s → Reachable start (reorg s to)
  | begin {s} (before : Nat) : Reachable start s → Reachable start (begin s before)
  | fold {s} (publish : Bool) : Reachable start s → Reachable start (folding s publish)
  | repair {s} (first reached : Nat) (read : Log) : Reachable start s → Fills s first reached read →
      Reachable start (repaired s read)

structure Sound (s : State) : Prop where
  sorted : Sorted s.log
  fresh : Fresh s.folded s.rows s.log
  bound : ∀ f, s.folded = some f → f ≤ s.last

-- Rows of deleted events are deleted, and new events are past the cursor.
theorem moved {s t : State} (sound : Sound s) (sorted : Sorted t.log) (gone : Event → Bool)
    (rows : t.rows = erase (s.log.filter gone) s.rows)
    (folded : t.folded = none ∨ t.folded = s.folded ∧ s.last ≤ t.last ∧ ∀ e ∈ s.log, gone e = false)
    (keeps : ∀ e ∈ s.log, gone e = false → e ∈ t.log)
    (new : ∀ e ∈ t.log, e ∈ s.log ∨ s.last < e.height) : Sound t := by
  refine ⟨sorted, fun k quiet => ?_, by have := sound.bound; grind⟩
  rw [rows, erase]
  split
  · rename_i h
    simp only [List.any_eq_true, List.mem_filter] at h
    have none_ : t.folded = none := by grind
    exact (silent (by simpa [none_, past] using quiet)).symm
  · rename_i h
    have stay : ∀ e ∈ s.log, keyed k e = true → e ∈ t.log := by
      simp only [List.any_eq_true, List.mem_filter, not_exists, not_and] at h
      intro e he hk
      exact keeps e he (by simpa using fun hg => h e ⟨he, hg⟩ hk)
    rw [sound.fresh k fun e he hk => ?_]
    · apply sameRights k sound.sorted sorted
      intro x hx
      simp only [facts, List.mem_map]
      constructor <;> rintro ⟨e, he, rfl⟩
      · exact ⟨e, stay e he hx, rfl⟩
      · refine ⟨e, (new e he).resolve_right fun late => ?_, rfl⟩
        have := quiet e he hx
        have := sound.bound
        cases hf : t.folded <;> grind [past]
    · have := quiet e (stay e he hk) hk
      rcases folded with h | h <;> simp_all [past]

theorem reachableSound {start : Nat} {s : State} (path : Reachable start s) : Sound s := by
  induction path with
  | empty => exact ⟨.nil, fun _ _ => rfl, by simp⟩
  | @range s r _ fits ih =>
    obtain ⟨sorted, mem⟩ := inserted (ih.sorted.filter (!stale s r ·)) fits.2.2.1
    refine moved ih sorted (stale s r) rfl ?_ (fun e he h => (mem e).mpr (.inl (by simp [he, h]))) ?_
    · have := fits.1
      cases h : s.log.any (stale s r) <;> simp_all [taken]; omega
    · intro e he
      have := fits.2.1 e
      simp only [inside, Bool.and_eq_true, decide_eq_true_eq] at this
      exact ((mem e).mp he).imp (List.mem_filter.mp · |>.1) fun h => (this h.1).1
  | reorg to _ ih =>
    exact moved ih (ih.sorted.filter _) (to < ·.height) rfl (.inl rfl)
      (fun e he h => List.mem_filter.mpr ⟨he, by simpa using h⟩) fun e he => .inl (List.mem_filter.mp he).1
  | begin before _ ih =>
    exact moved ih ih.sorted (fun _ => false) (by rw [List.filter_eq_nil_iff.mpr (by simp)]; rfl)
      (.inl rfl) (fun _ he _ => he) fun _ he => .inl he
  | @fold s publish _ ih =>
    refine ⟨ih.sorted, fun k _ => congrFun (foldExact ih.fresh) k, fun f h => ?_⟩
    cases publish
    · exact ih.bound f h
    · simp_all [folding]
  | repair _ _ read _ _ ih =>
    obtain ⟨_, _, rights⟩ := repairRights _ read
    refine ⟨List.pairwise_map.mpr (ih.sorted.imp fun h => ?_), fun k h => ?_, ih.bound⟩
    · rwa [(bareEq.mp (fillBare read _)).1, (bareEq.mp (fillBare read _)).1]
    · rw [rights k]
      refine ih.fresh k fun e he hk => ?_
      have b := fillBare read e
      have height : (fill read e).height = e.height := congrArg (·.height) b
      have := h (fill read e) (List.mem_map.mpr ⟨e, he, rfl⟩) (by simpa [keyed, (bareEq.mp b).2] using hk)
      simpa [repaired, past, height] using this

-- The next fold of any state, full or incremental.
theorem everyFold {start : Nat} {s : State} (path : Reachable start s) :
    fold s.folded s.rows s.log = fold none (fun _ => none) s.log ∧
    fold none (fun _ => none) s.log = fun k => replay k s.log := by
  have clean : fold none (fun _ => none) s.log = _ :=
    foldExact fun k h => (silent (by simpa [past] using h)).symm
  exact ⟨(foldExact (reachableSound path).fresh).trans clean.symm, clean⟩

/-! ## Reorganizations and replays against a chain -/

-- Accepted ranges, each with a property, and folds between them.
inductive Run (p : State → Range → Prop) (first : State) : State → Prop
  | start : Run p first first
  | range {s} (r : Range) : Run p first s → p s r → Fits s r → Run p first (taken s r)
  | fold {s} (publish : Bool) : Run p first s → Run p first (folding s publish)

theorem runs {p : State → Range → Prop} {start : Nat} {s t : State} (path : Reachable start s)
    (run : Run p s t) : Reachable start t := by
  induction run with
  | start => exact path
  | range r _ _ fits ih => exact ih.range r fits
  | fold publish _ ih => exact ih.fold publish

-- A rewind to a common block, then the replacement read completely, then a
-- fold: the rights of a clean replay of the new branch. The old log may hold
-- any events past the common block.
theorem reorgExact {start : Nat} {s t : State} (branch : Log) (to : Nat)
    (path : Reachable start s) (ordered : Sorted branch)
    (common : ∀ x, x.height ≤ to → (x ∈ facts s.log ↔ x ∈ facts branch))
    (run : Run (fun s r => ∀ x, x ∈ facts r.answer ↔ x ∈ facts branch ∧ inside s r x = true)
      (reorg s to) t) :
    fold t.folded t.rows t.log = fun k => replay k (rewind t.last branch) := by
  have path := path.reorg to
  have cut : ∀ n log x, x ∈ facts (rewind n log) ↔ x ∈ facts log ∧ x.height ≤ n := by
    intro n log x
    simp only [facts, rewind, List.mem_map, List.mem_filter, decide_eq_true_eq]
    constructor <;> grind [bare]
  have follows : ∀ x, x ∈ facts t.log ↔ x ∈ facts branch ∧ x.height ≤ t.last := by
    induction run with
    | start => exact fun x => (cut to s.log x).trans (and_congr_left (common x))
    | range r before complete fits ih =>
      intro x
      rw [accepted (reachableSound (runs path before)).sorted fits, ih x, complete x]
      have := fits.1
      simp only [inside, taken, Bool.and_eq_true, Bool.and_eq_false_iff, decide_eq_true_eq,
        decide_eq_false_iff_not]
      grind
    | fold _ _ ih => exact ih
  have sound := reachableSound (runs path run)
  rw [foldExact sound.fresh]
  funext k
  exact sameRights k sound.sorted (ordered.filter _) fun x _ => (follows x).trans (cut _ _ x).symm

-- A stored event the chain has at its position. Its sender may be missing.
def Genuine (chain : Log) (e : Event) :=
  ∃ c ∈ chain, bare c = bare e ∧ (e.value.sender = none ∨ e.value.sender = c.value.sender)

-- What a replay takes from an endpoint. It may leave out any log.
structure Honest (chain : Log) (r : Range) : Prop where
  logs : ∀ u ∈ r.answer, Genuine chain u
  blooms : ∀ c ∈ chain, ∀ b, r.blocks c.height = some b → ∀ i ∈ items c, b.bloom i = true
  whole : ∀ c ∈ chain, ∀ b, r.blocks c.height = some b → ∀ all, b.logs = some all →
    ∃ l ∈ all, pos l = pos c

-- A range that leaves out a genuine stored event is refused.
theorem omissionRefused {chain : Log} {s : State} {r : Range} (honest : Honest chain r)
    {e : Event} (stored : e ∈ s.log) (genuine : Genuine chain e) (within : inside s r e = true)
    (omitted : ∀ u ∈ r.answer, pos u ≠ pos e) : ¬Fits s r := by
  intro ⟨_, _, _, all⟩
  obtain ⟨c, hc, eq, _⟩ := genuine
  have height : c.height = e.height := congrArg (·.height) eq
  have at_ : pos c = pos e := (bareEq.mp eq).1
  have := all e stored
  simp only [checked, within, Bool.not_true, Bool.false_or, Bool.or_eq_true, List.any_eq_true,
    beq_iff_eq, Option.any_eq_true, Bool.not_eq_true', List.all_eq_true] at this
  rcases this with ⟨u, hu, h⟩ | ⟨b, hb, none_ | ⟨logs, hl, answered⟩⟩
  · exact omitted u hu h
  · obtain ⟨r, kind, both⟩ : ∃ r kind, items c = [.registry r, .signature kind] := ⟨_, _, rfl⟩
    have holds := honest.blooms c hc b (height ▸ hb)
    simp only [both, List.forall_mem_cons] at holds
    have : mayHold b.bloom = true := by
      simp only [mayHold, Bool.and_eq_true, Bool.or_eq_true, List.any_eq_true]
      exact ⟨by cases r <;> simp [holds.1], kind, List.mem_finRange _, holds.2.1⟩
    simp [this] at none_
  · obtain ⟨l, mem, same_⟩ := honest.whole c hc b (height ▸ hb) logs hl
    obtain ⟨u, hu, h⟩ := answered l mem
    exact omitted u hu (h.trans (same_.trans at_))

-- No run of ranges loses a genuine stored event. A run has no rewind.
theorem nothingLost {start : Nat} {chain : Log} {s t : State} (path : Reachable start s)
    (ordered : Sorted chain) (run : Run (fun _ r => Honest chain r) s t) {e : Event}
    (stored : e ∈ s.log) (genuine : Genuine chain e) :
    ∃ x ∈ t.log, bare x = bare e ∧ Genuine chain x := by
  induction run with
  | start => exact ⟨e, stored, rfl, genuine⟩
  | fold _ _ ih => exact ih
  | @range s r before honest fits ih =>
    obtain ⟨x, hx, eq, gx⟩ := ih
    have sorted := (reachableSound (runs path before)).sorted
    have found : bare x ∈ facts (taken s r).log := by
      rw [accepted sorted fits]
      cases h : inside s r x with
      | false => exact .inl ⟨List.mem_map.mpr ⟨x, hx, rfl⟩, h⟩
      | true =>
        apply Classical.byContradiction
        intro no
        refine omissionRefused honest hx gx h (fun u hu at_ => no (.inr ?_)) fits
        obtain ⟨c, hc, ec, _⟩ := gx
        obtain ⟨d, hd, ed, _⟩ := honest.logs u hu
        have := unique ordered hc hd (by rw [(bareEq.mp ec).1, (bareEq.mp ed).1, at_])
        exact List.mem_map.mpr ⟨u, hu, by rw [← ed, ← this, ec]⟩
    obtain ⟨y, hy, same_⟩ := List.mem_map.mp found
    refine ⟨y, hy, same_.trans eq, ?_⟩
    rcases ((inserted (sorted.filter _) fits.2.2.1).2 y).mp hy with h | h
    · exact unique sorted (List.mem_filter.mp h).1 hx (bareEq.mp same_).1 ▸ gx
    · exact honest.logs y h.1

-- The owner is the receiver of the token's last transfer.
theorem lastTransfer (registry : Registry) (token : Nat) {log : Log} (sorted : Sorted log)
    {e : Event} (stored : e ∈ log) {to : Nat} (body : e.value.body = .transfer registry token to) :
    ∃ l ∈ log, ∃ owner, l.value.body = .transfer registry token owner ∧ pos e ≤ pos l ∧
      (legs (replay (.token registry token) log)).1 = nonzero owner := by
  rw [← List.reverse_reverse log] at sorted stored ⊢
  generalize log.reverse = rev at sorted stored ⊢
  induction rev with
  | nil => simp at stored
  | cons x xs ih =>
    rw [List.reverse_cons] at sorted stored ⊢
    simp only [Sorted, List.pairwise_append, List.mem_append, List.mem_singleton] at ih sorted stored ⊢
    simp only [replay, List.foldl_append, List.foldl_cons, List.foldl_nil] at ih ⊢
    by_cases last : ∃ owner, x.value.body = .transfer registry token owner
    · obtain ⟨owner, hx⟩ := last
      exact ⟨x, .inr rfl, owner, hx, by grind, by simp [one, keyed, key, hx, act, legs, nonzero]⟩
    · obtain ⟨l, hl, owner, hb, hp, ho⟩ := ih sorted.1 (by grind)
      refine ⟨l, .inl hl, owner, hb, hp, ho ▸ ?_⟩
      unfold one
      split
      · cases hb : x.value.body <;> simp_all [keyed, key, act, legs]
      · rfl

-- An event of the log after a run is the chain's in position and body, or is a
-- stored one of a block that the run did not read.
theorem reread {start : Nat} {chain : Log} {s t : State} (path : Reachable start s)
    (run : Run (fun _ r => Honest chain r) s t) : s.last ≤ t.last ∧ ∀ x ∈ facts t.log,
      x ∈ facts chain ∨ x ∈ facts s.log ∧ (x.height ≤ s.last ∨ t.last < x.height) := by
  induction run with
  | start => exact ⟨Nat.le_refl _, fun x hx => .inr ⟨hx, by omega⟩⟩
  | fold _ _ ih => exact ih
  | @range u r before honest fits ih =>
    refine ⟨Nat.le_trans ih.1 (Nat.le_of_lt fits.1), fun x hx => ?_⟩
    rcases (accepted (reachableSound (runs path before)).sorted fits x).mp hx with ⟨h, out⟩ | h
    · simp only [inside, Bool.and_eq_false_iff, decide_eq_false_iff_not] at out
      exact (ih.2 x h).imp_right fun ⟨h, _⟩ => ⟨h, by simp only [taken]; omega⟩
    · obtain ⟨v, hv, rfl⟩ := List.mem_map.mp h
      obtain ⟨c, hc, eq, _⟩ := honest.logs v hv
      exact .inl (List.mem_map.mpr ⟨c, hc, eq⟩)

-- A replay from any block, over any ranges and with any omissions: if the
-- stored events it did not read again are the chain's in position and body, the
-- owner it folds is the receiver of a transfer of the chain at or after every
-- genuine stored one.
theorem neverBack {start : Nat} {chain : Log} {s t : State} (before : Nat)
    (path : Reachable start s) (ordered : Sorted chain)
    (run : Run (fun _ r => Honest chain r) (begin s before) t)
    (outside : ∀ x ∈ facts s.log, x.height ≤ min s.last before ∨ t.last < x.height → x ∈ facts chain)
    (registry : Registry) (token : Nat) {e : Event} (stored : e ∈ s.log) (genuine : Genuine chain e)
    {to : Nat} (body : e.value.body = .transfer registry token to) :
    ∃ c ∈ chain, ∃ owner, c.value.body = .transfer registry token owner ∧ pos e ≤ pos c ∧
      (legs (fold t.folded t.rows t.log (.token registry token))).1 = nonzero owner := by
  have path := path.begin before
  obtain ⟨x, hx, eq, _⟩ := nothingLost path ordered run stored genuine
  have sound := reachableSound (runs path run)
  obtain ⟨at_, same_⟩ := bareEq.mp eq
  rw [foldExact sound.fresh, ← at_]
  obtain ⟨l, hl, owner, hb, hp, ho⟩ := lastTransfer registry token sound.sorted hx (same_.trans body)
  have found := ((reread path run).2 _ (List.mem_map.mpr ⟨l, hl, rfl⟩)).elim id fun h => outside _ h.1 h.2
  obtain ⟨c, hc, eq⟩ := List.mem_map.mp found
  obtain ⟨at_, same_⟩ := bareEq.mp eq
  exact ⟨c, hc, owner, same_.trans hb, Nat.le_trans hp (Nat.le_of_eq at_.symm), ho⟩

-- What an accepted range can lack: an event of the chain that the answer left
-- out and that the log did not hold as the chain has it.
theorem onlyUnstored {start : Nat} {chain : Log} {s : State} {r : Range} (path : Reachable start s)
    (ordered : Sorted chain) (honest : Honest chain r) (fits : Fits s r) {c : Event}
    (missing : bare c ∉ facts (taken s r).log) :
    bare c ∉ facts r.answer ∧ ∀ e ∈ s.log, Genuine chain e → bare e ≠ bare c := by
  refine ⟨fun h => missing ((accepted (reachableSound path).sorted fits _).mpr (.inr h)), ?_⟩
  intro e he genuine eq
  obtain ⟨x, hx, eq', _⟩ := nothingLost path ordered (.range r .start honest fits) he genuine
  exact missing (List.mem_map.mpr ⟨x, hx, eq'.trans eq⟩)

/-! ## Each guard removed, on parcel 5 -/

namespace Without

def nothing : Rows := fun _ => none
def ev (block : Nat) (body : Body) : Event := ⟨block, {index := 0, body}⟩
def sale (block to : Nat) : Event := ev block (.transfer .land 5 to)
def rights (rows : Rows) := legs (rows (.token .land 5))
def indexed (log : Log) (last : Nat) : State := folding ⟨log, nothing, last, none⟩ true
def next (s : State) := (rights (folding s true).rows).1

-- A rewind that stays published: the next fold is not the full fold, and the
-- owner's row is not written back.
theorem stillPublished : let s := indexed [sale 1 1, sale 5 2] 5
    let t := {reorg s 1 with folded := s.folded}
    (rights (fold t.folded t.rows t.log)).1 = none ∧
    (rights (fold none nothing t.log)).1 = some 1 := by decide

-- What is read of a block that holds these events and no others.
def blockOf (chain : Log) (block : Nat) : Option Block :=
  let logs := chain.filter (·.height == block)
  some ⟨fun i => logs.any fun c => (items c).contains i, some logs⟩

-- Deleting the stored events of a range and writing back what was answered: an
-- endpoint without the second sale gives the parcel back to its former owner.
def replaced (s : State) (r : Range) : State :=
  ⟨insert (s.log.filter (!inside s r ·)) r.answer, erase (s.log.filter (inside s r)) s.rows, r.upto, none⟩

theorem formerOwner : let chain := [sale 1 1, sale 5 2]
    let s := begin (indexed chain 5) 3
    let r : Range := ⟨5, blockOf chain, []⟩
    next (replaced s r) = some 1 ∧ ¬Fits s r := by decide

-- Without each assumption on the endpoint: a header with a false bloom, a block read
-- as whole without its sale, and an answer without a sale that the log does not hold.
theorem falseBloom : let s := begin (indexed [sale 1 1, sale 5 2] 5) 3
    let r : Range := ⟨5, fun _ => some ⟨fun _ => false, none⟩, []⟩
    Fits s r ∧ next (taken s r) = some 1 := by decide

theorem partBlock : let chain := [sale 1 1, sale 5 2]
    let s := begin (indexed chain 5) 3
    let r : Range := ⟨5, fun n => (blockOf chain n).map fun b => {b with logs := some []}, []⟩
    Fits s r ∧ next (taken s r) = some 1 := by decide

theorem unstored : let s := begin (indexed [sale 1 1] 5) 3
    let r : Range := ⟨5, blockOf [sale 1 1, sale 5 2], []⟩
    Fits s r ∧ next (taken s r) = some 1 := by decide

end Without
end Land
#print axioms Land.queryReplay
#print axioms Land.everyFold
#print axioms Land.reorgExact
#print axioms Land.accepted
#print axioms Land.omissionRefused
#print axioms Land.nothingLost
#print axioms Land.reread
#print axioms Land.neverBack
#print axioms Land.onlyUnstored
#print axioms Land.repairRights
#print axioms Land.repairFills
#print axioms Land.Without.stillPublished
#print axioms Land.Without.formerOwner
#print axioms Land.Without.falseBloom
#print axioms Land.Without.partBlock
#print axioms Land.Without.unstored
