import Ingestion

-- answerCovers: an answer that is taken came from a node with the last block
--   on the held header's branch, and has every log asked for there.
-- neverPast: whatever the walk was answered, the logs stored with a cursor are
--   all the matching logs up to it on its block's branch.
-- servedWhole: a published full history holds every log of the filter its row
--   names, and goes on holding every log of a smaller one that takes over,
--   through any reorg.
-- gapReported: when a filter grows, the old publication stays served without
--   the new logs, and its row then has another name than the declared filter.
--
-- Waiting for #6252: judge, and with it answerCovers and neverPast.
-- Waiting for #6271: the name and full_history in claim, rebuild and recover.
--
-- Assumed:
-- * a block hash fixes the block's ancestors and their logs (Rooted);
-- * a node returns every matching log of the blocks it has. It need not say
--   which blocks it lacks (Honest);
-- * one node answers a batch in order and stays on its branch meanwhile (Steady);
-- * the headers one read compares are on one branch. That includes the end
--   header of a window that an endpoint narrowed (Fair);
-- * a window's requests cover every address and topic of the filter (Fair).
--   Collections found while walking are outside;
-- * a filter's name stands for one filter. While a row has a name, no window of
--   a filter that takes less commits, and no such filter claims the row unread
--   (Careful). A release that walks with another filter between a rebuild and
--   the return of the newer one breaks this, and the row does not show it;
-- * an operator writes a name only for a history that holds it (Careful).
namespace Sources
open Ingestion

structure Header where
  (number hash : Nat)
  deriving DecidableEq

-- One reply of a JSON-RPC batch: none, a null result, an error, a result. An error
-- that says the header's block is missing is a null one (is_missing_block).
inductive Reply (α : Type) where
  | missing | null | refused | given (value : α)
  deriving DecidableEq

inductive Verdict where
  | unsent | absent | malformed | otherBranch | narrower
  | took (logs : List Event)
  deriving DecidableEq

-- Rpc::logs_with_end, after the HTTP status and errors about the endpoint,
-- which take no logs. `held` is the header given to Rpc::on_branch. `stop` is
-- the reply with that block, none when numbered_header cannot read it.
-- `narrower` is a refusal: the caller asks a narrower range or fails.
def judge (held : Option Header) (upper : Nat) (stop : Reply (Option Header))
    (logs : Reply (List Event)) : Verdict :=
  let last := held.elim upper Header.number
  if last < upper then .unsent
  else if stop = .null then .absent
  else match logs with
    | .given xs => match stop with
      | .refused => .narrower
      | .given (some h) =>
        if h.number ≠ last then .malformed
        else if held.all (fun b => b.hash == h.hash) then .took xs else .otherBranch
      | _ => .malformed
    | _ => .narrower

-- The hash at each height, and the logs that the index asks for.
structure Branch where
  hash : Nat → Nat
  logs : List Event

def Rooted (real : Branch → Prop) : Prop :=
  ∀ a b, real a → real b → ∀ n, a.hash n = b.hash n →
    ∀ e, e.block ≤ n → (e ∈ a.logs ↔ e ∈ b.logs)

-- The node that answers a batch: what it has at the header, then at the logs.
structure Node where
  (early late : Branch)
  (earlyHeight lateHeight : Nat)

-- One batch of a window: the logs its addresses and topics take, the last
-- block it ends at after narrowing, and the two replies.
structure Ask where
  share : Event → Bool
  upper : Nat
  stop : Reply (Option Header)
  logs : Reply (List Event)

def Honest (node : Node) (last lower : Nat) (a : Ask) : Prop :=
  (∀ h, a.stop = .given (some h) → h.number = last →
    last ≤ node.earlyHeight ∧ h.hash = node.early.hash last) ∧
  ∀ xs, a.logs = .given xs → ∀ e, e ∈ xs ↔ e ∈ node.late.logs ∧ a.share e = true ∧
    lower ≤ e.block ∧ e.block ≤ a.upper ∧ e.block ≤ node.lateHeight

def Steady (node : Node) (last : Nat) : Prop :=
  last ≤ node.earlyHeight →
    last ≤ node.lateHeight ∧ node.late.hash last = node.early.hash last

variable {real : Branch → Prop} {start lower : Nat} {held : Header} {c : Branch}

-- An answer that is taken came from a node with the last block, on the branch
-- of the held header, and has every log asked for there.
theorem answerCovers (rooted : Rooted real) {a : Ask} {xs : List Event} {node : Node}
    (took : judge (some held) a.upper a.stop a.logs = .took xs)
    (honest : Honest node held.number lower a) (steady : Steady node held.number)
    (known : real node.late) (ours : real c) (on : c.hash held.number = held.hash) :
    (a.upper ≤ held.number ∧ held.number ≤ node.earlyHeight ∧
      node.early.hash held.number = held.hash) ∧
    covers (c.logs.filter a.share) lower a.upper xs := by
  have : ∃ h, a.stop = .given (some h) ∧ a.logs = .given xs ∧ h.number = held.number ∧
      a.upper ≤ held.number ∧ held.hash = h.hash := by
    simp only [judge, Option.elim] at took
    grind
  obtain ⟨h, stopped, given, number, enough, branch⟩ := this
  obtain ⟨has, hash⟩ := honest.1 h stopped number
  obtain ⟨height, kept⟩ := steady has
  refine ⟨⟨enough, has, by rw [← hash, branch]⟩, fun e => ?_⟩
  have := rooted _ _ known ours held.number (by rw [kept, ← hash, ← branch, on]) e
  rw [honest.2 xs given e, List.mem_filter]
  grind

-- logs::fetch_window: every batch of the window is taken, and the logs past
-- the narrowest are dropped.
def gather (held : Header) (reached : Nat) : List Ask → Option (List Event)
  | [] => some []
  | a :: rest => match judge (some held) a.upper a.stop a.logs with
    | .took xs =>
      if reached ≤ a.upper then
        (gather held reached rest).map (xs.filter (fun e => decide (e.block ≤ reached)) ++ ·)
      else none
    | _ => none

-- The cursor, none before the first window, and the logs stored with it.
structure Walk where
  cursor : Option Header
  stored : List Event

def next (start : Nat) (w : Walk) : Nat := w.cursor.elim start (·.number + 1)

-- One read of walker::read_window: the hash the endpoint gives at the cursor,
-- the header it holds, the one where the window ended, and the batches.
structure Read where
  prior : Nat
  (held reached : Header)
  asks : List Ask

-- The logs commit with the cursor. A refusal, or another hash at the cursor,
-- leaves both. Protocol.lean has the rewinds.
def advance (start : Nat) (w : Walk) (r : Read) : Walk :=
  match gather r.held r.reached.number r.asks with
  | some xs =>
    if next start w ≤ r.reached.number ∧ w.cursor.all (fun m => m.hash == r.prior) then
      ⟨some r.reached, w.stored ++ xs⟩
    else w
  | none => w

def Fair (real : Branch → Prop) (start : Nat) (w : Walk) (r : Read) : Prop :=
  ∃ c, real c ∧ c.hash r.held.number = r.held.hash ∧
    c.hash r.reached.number = r.reached.hash ∧
    (∀ m, w.cursor = some m → c.hash m.number = r.prior) ∧
    (∀ e ∈ c.logs, ∃ a ∈ r.asks, a.share e = true) ∧
    ∀ a ∈ r.asks, ∃ node, real node.late ∧ Honest node r.held.number (next start w) a ∧
      Steady node r.held.number

inductive Reached (real : Branch → Prop) (start : Nat) : Walk → Prop where
  | empty : Reached real start ⟨none, []⟩
  | read (w : Walk) (r : Read) : Reached real start w → Fair real start w r →
      Reached real start (advance start w r)

theorem gatherCovers (rooted : Rooted real) {reached : Nat} (ours : real c)
    (on : c.hash held.number = held.hash) :
    ∀ {asks : List Ask} {xs : List Event}, gather held reached asks = some xs →
      (∀ a ∈ asks, ∃ node, real node.late ∧ Honest node held.number lower a ∧
        Steady node held.number) →
      ∀ e, e ∈ xs ↔ e ∈ c.logs ∧ (∃ a ∈ asks, a.share e = true) ∧
        lower ≤ e.block ∧ e.block ≤ reached := by
  intro asks
  induction asks with
  | nil => intro xs eq; cases eq; simp
  | cons a rest ih =>
    intro xs eq nodes e
    unfold gather at eq
    split at eq
    · rename_i ys took
      split at eq
      · obtain ⟨zs, more, rfl⟩ := Option.map_eq_some_iff.mp eq
        obtain ⟨node, known, honest, steady⟩ := nodes a List.mem_cons_self
        have one := (answerCovers rooted took honest steady known ours on).2 e
        have others := ih more (fun b mem => nodes b (List.mem_cons_of_mem _ mem)) e
        simp only [List.mem_append, List.mem_filter, decide_eq_true_eq, one, others]
        grind
      · contradiction
    · contradiction

theorem neverPast (rooted : Rooted real) {w : Walk} (path : Reached real start w) :
    (∀ e ∈ w.stored, start ≤ e.block ∧ e.block < next start w) ∧
    ∀ m, w.cursor = some m → start ≤ m.number ∧ ∀ c, real c → c.hash m.number = m.hash →
      ∀ e, e.block ≤ m.number → (e ∈ w.stored ↔ e ∈ c.logs ∧ start ≤ e.block) := by
  induction path with
  | empty => simp
  | read w r _ fair ih =>
    unfold advance
    split
    · rename_i xs took
      split
      · rename_i ok
        obtain ⟨c, ours, on, ended, prior, shares, nodes⟩ := fair
        have cover := gatherCovers rooted ours on took nodes
        obtain ⟨cursor, stored⟩ := w
        have twin := fun d theirs same e => rooted c d ours theirs r.reached.number
          (ended.trans (Eq.symm same)) e
        cases cursor <;> grind [next]
      · exact ih
    · exact ih

-- Without the header: an honest node that lacks block 5 answers an empty list,
-- and a rule that takes any list would store it as whole. With the logs asked
-- before the header, the node can get block 5 in between.
theorem withoutHeader :
    let node : Node := ⟨⟨id, [⟨5, 0, 0⟩]⟩, ⟨id, [⟨5, 0, 0⟩]⟩, 4, 4⟩
    Honest node 5 1 ⟨fun _ => true, 5, .null, .given []⟩ ∧ ⟨5, 0, 0⟩ ∈ node.late.logs ∧
    judge (some ⟨5, 5⟩) 5 .null (.given []) = .absent := by
  exact ⟨⟨by simp, by simp⟩, by simp, rfl⟩

theorem logsFirst :
    let node : Node := ⟨⟨id, [⟨5, 0, 0⟩]⟩, ⟨id, [⟨5, 0, 0⟩]⟩, 5, 4⟩
    Honest node 5 1 ⟨fun _ => true, 5, .given (some ⟨5, 5⟩), .given []⟩ ∧ ¬Steady node 5 ∧
    judge (some ⟨5, 5⟩) 5 (.given (some ⟨5, 5⟩)) (.given []) = .took [] := by
  exact ⟨⟨by simp, by simp⟩, by simp [Steady], rfl⟩

-- Event.payload is a log's kind: its contract and topics. In production each
-- read has its own first block. A name is a filter_id; `meaning` is its filter.
structure Filter where
  start : Nat
  kinds : List Nat

def Filter.takes (f : Filter) (e : Event) : Bool :=
  decide (f.start ≤ e.block) && f.kinds.contains e.payload

-- A row of shop.chain_cursor and its logs. `next` is last_block + 1,
-- `published` is folded_block + 1 and `full` is full_history.
structure Index where
  (start next : Nat)
  full : Bool
  (name published : Option Nat)
  stored : List Event

-- chain_walk::claim: a row that has read no block can take the declared name.
def claimName (start next : Nat) (old : Option Nat) (asked declared : Nat) : Option Nat :=
  if next ≤ start ∧ start ≤ asked then some declared else old

-- chain_walk::claim: whether such a row starts no later than the index, at `first`.
def claimFull (start next : Nat) (old : Bool) (first : Nat) : Bool :=
  if next ≤ start then decide (start ≤ first) else old

-- A job's claim, a window read with the running release's filter, the
-- publication, an operator's rebuild, chain_walk::recover (to a checkpoint or
-- to the start), and a name an operator writes after another repair.
-- `declared` is the running release's name, `asked` the node's start block and
-- `named` the one in the request for a rebuild. A refused rebuild leaves the
-- cursor in quarantine, here only unpublished.
inductive Change where
  | claim (declared asked : Nat)
  | window (declared upper : Nat)
  | publish
  | rebuild (declared asked : Nat) (named : Option Nat)
  | recover (declared : Nat) (kept : Option Nat)
  | attest (name : Nat)

-- The filter of the release that makes a change.
def Change.release : Change → Option Nat
  | .claim d _ | .window d _ | .rebuild d _ _ | .recover d _ => some d
  | .publish | .attest _ => none

def act (meaning : Nat → Filter) (chain : List Event) (i : Index) : Change → Index
  | .claim declared asked =>
    { i with name := claimName i.start i.next i.name asked declared,
             full := claimFull i.start i.next i.full (meaning declared).start }
  | .window declared upper =>
    if i.next ≤ upper then
      { i with next := upper + 1, stored := i.stored ++ chain.filter (fun e =>
          (meaning declared).takes e && decide (i.next ≤ e.block ∧ e.block ≤ upper)) }
    else i
  | .publish => if i.full ∧ i.start < i.next then { i with published := some i.next } else i
  | .rebuild declared asked named =>
    if asked = named.getD i.start then
      ⟨asked, asked, decide (asked ≤ (meaning declared).start), some declared, none, []⟩
    else { i with published := none }
  | .recover _ (some block) =>
    if i.start ≤ block ∧ block + 1 < i.next then
      { i with next := block + 1, published := none,
               stored := i.stored.filter (fun e => decide (e.block ≤ block)) }
    else i
  | .recover declared none =>
    { i with next := i.start, published := none, stored := [],
             full := decide (i.start ≤ (meaning declared).start),
             name := if i.start ≤ (meaning declared).start then some declared else i.name }
  | .attest name => { i with name := some name }

-- Every log that `takes` selects is stored, from the start to the cursor.
def Holds (chain : List Event) (takes : Event → Bool) (i : Index) : Prop :=
  (∀ e ∈ chain, takes e = true → i.start ≤ e.block → e.block < i.next → e ∈ i.stored) ∧
  ∀ p, i.published = some p → p ≤ i.next

-- No release reads, or claims unread, with a filter that takes less than the
-- row's name says, unless the row takes its name. An operator writes a name only
-- for a history that holds it.
def Careful (meaning : Nat → Filter) (chain : List Event) (i : Index) : Change → Prop
  | .claim declared asked => i.next ≤ i.start → asked < i.start → ∀ name, i.name = some name →
      ∀ e, (meaning name).takes e = true → (meaning declared).takes e = true
  | .window declared _ => ∀ name, i.name = some name → ∀ e,
      (meaning name).takes e = true → (meaning declared).takes e = true
  | .attest name => Holds chain (meaning name).takes i ∧ i.start ≤ (meaning name).start
  | _ => True

-- After a reorg the endpoint is on the branch `other`. chain_walk::recover keeps
-- a checkpoint below the cursor that both branches have, or nothing.
def Shared (chain other : List Event) (i : Index) (kept : Option Nat) : Prop :=
  ∀ b, kept = some b → i.start ≤ b ∧ b + 1 < i.next ∧
    ∀ e, e.block ≤ b → (e ∈ other ↔ e ∈ chain)

-- The changes from (chain, i) on, by releases whose filters have `takes`.
inductive Run (meaning : Nat → Filter) (takes : Event → Bool) (chain : List Event) (i : Index) :
    List Event → Index → Prop where
  | none : Run meaning takes chain i chain i
  | step (now : List Event) (j : Index) (c : Change) : Run meaning takes chain i now j →
      (∀ d, c.release = some d → ∀ e, takes e = true → (meaning d).takes e = true) →
      Run meaning takes chain i now (act meaning now j c)
  | reorg (now other : List Event) (j : Index) (declared : Nat) (kept : Option Nat) :
      Run meaning takes chain i now j → Shared now other j kept →
      (∀ e, takes e = true → (meaning declared).takes e = true) →
      Run meaning takes chain i other (act meaning other j (.recover declared kept))

-- From the first claim, or from a row written before names were recorded.
inductive Kept (meaning : Nat → Filter) : List Event → Index → Prop where
  | new (chain : List Event) (declared asked : Nat) : Kept meaning chain
      ⟨asked, asked, decide (asked ≤ (meaning declared).start), some declared, none, []⟩
  | unnamed (chain : List Event) (i : Index) : i.name = none →
      (∀ p, i.published = some p → p ≤ i.next) → Kept meaning chain i
  | step (chain : List Event) (i : Index) (c : Change) : Kept meaning chain i →
      Careful meaning chain i c → Kept meaning chain (act meaning chain i c)
  | reorg (chain other : List Event) (i : Index) (declared : Nat) (kept : Option Nat) :
      Kept meaning chain i → Shared chain other i kept →
      Kept meaning other (act meaning other i (.recover declared kept))

variable {meaning : Nat → Filter} {chain now : List Event} {i j : Index}

-- A history that is full or published starts no later than what `takes` selects.
def Early (takes : Event → Bool) (i : Index) : Prop :=
  i.full = true ∨ i.published.isSome = true → ∀ e, takes e = true → i.start ≤ e.block

theorem holdsRun {takes : Event → Bool} (holds : Holds chain takes i) (early : Early takes i)
    (run : Run meaning takes chain i now j) : Holds now takes j ∧ Early takes j := by
  induction run with
  | none => exact ⟨holds, early⟩
  | step now j c _ reads ih => cases c with
    | recover d kept =>
      have := reads d rfl
      cases kept <;> grind [act, Holds, Early, Filter.takes]
    | claim d _ | window d _ | rebuild d _ _ =>
      have := reads d rfl
      grind [act, Holds, Early, Filter.takes, claimFull]
    | _ => grind [act, Holds, Early]
  | reorg now other j declared kept _ shared reads ih =>
    cases kept <;> grind [act, Holds, Early, Shared, Filter.takes]

theorem keptHolds (path : Kept meaning chain i) :
    (∀ p, i.published = some p → p ≤ i.next) ∧ ∀ name, i.name = some name →
      Holds chain (meaning name).takes i ∧
        (i.full = true → ∀ e, (meaning name).takes e = true → i.start ≤ e.block) := by
  induction path with
  | new chain declared asked => grind [Holds, Filter.takes]
  | unnamed chain i none height => grind
  | reorg chain other i declared kept _ shared ih =>
    cases kept <;> grind [act, Holds, Shared, Filter.takes]
  | step chain i c _ careful ih =>
    cases c with
    | recover d kept => cases kept <;> grind [act, Holds, Filter.takes]
    | _ => grind [act, Holds, claimName, claimFull, Careful, Filter.takes]

-- Take `declared` = the row's name and Run.none for a history as it stands, or
-- a smaller filter and the changes since it took over.
theorem servedWhole (path : Kept meaning chain i) (full : i.full = true)
    {name declared p : Nat} (named : i.name = some name)
    (within : ∀ e, (meaning declared).takes e = true → (meaning name).takes e = true)
    (run : Run meaning (meaning declared).takes chain i now j)
    (served : j.published = some p) (e : Event) (mem : e ∈ now)
    (takes : (meaning declared).takes e = true) (upto : e.block < p) : e ∈ j.stored := by
  obtain ⟨height, names⟩ := keptHolds path
  obtain ⟨holds, first⟩ := names name named
  obtain ⟨⟨whole, high⟩, early⟩ := holdsRun (takes := (meaning declared).takes)
    ⟨fun e mem takes => holds.1 e mem (within e takes), height⟩
    (fun _ e takes => first full e (within e takes)) run
  exact whole e mem takes (early (.inr (by simp [served])) e takes) (by have := high p served; omega)

theorem gapReported (path : Kept meaning chain i) (full : i.full = true) {p declared : Nat}
    (served : i.published = some p) (e : Event) (mem : e ∈ chain)
    (takes : (meaning declared).takes e = true) (upto : e.block < p)
    (lost : e ∉ i.stored) : i.name ≠ some declared := fun named =>
  lost (servedWhole path full named (fun _ h => h) .none served e mem takes upto)

-- Filter 1 takes kind 0 and filter 2 kinds 0 and 1. Without a rewind, the grown
-- filter's log at block 4 is missing under a standing publication.
theorem grownStillServed :
    let i := [.window 1 5, .publish, .claim 2 1, .window 2 6, .publish].foldl
      (act (fun n => ⟨1, if n = 2 then [0, 1] else [0]⟩) [⟨3, 0, 0⟩, ⟨4, 0, 1⟩])
      ⟨1, 1, true, some 1, none, []⟩
    i.published = some 7 ∧ i.name = some 1 ∧ ⟨4, 0, 1⟩ ∉ i.stored := by decide

end Sources
#print axioms Sources.answerCovers
#print axioms Sources.neverPast
#print axioms Sources.withoutHeader
#print axioms Sources.logsFirst
#print axioms Sources.servedWhole
#print axioms Sources.gapReported
#print axioms Sources.grownStillServed
