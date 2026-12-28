import Lifecycle

namespace Protocol
open Lifecycle Market

-- Heights count covered blocks from deployment. The empty prefix is 0.
-- Positions within a block follow log_index. Empty blocks still advance.
structure Block where
  actions : List Action
  sales : List Asset
abbrev Chain := List Block

def actions (c : Chain) := c.zipIdx.flatMap fun (b, i) =>
  b.actions.map (Row.mk (i+1))
def assets (c : Chain) := c.zipIdx.flatMap fun (b, i) =>
  b.sales.map (Row.mk (i+1))

structure View where
  market : Result
  sales : Nat → Option (Row Nat)

def fold (c : Chain) : View :=
  ⟨observe (actions c), fun t => descending (publicSale t) (assets c)⟩
def referenceReplay (c : Chain) : View :=
  ⟨replay (actions c), fun t => latest (publicSale t) (assets c)⟩

theorem foldCorrect (c : Chain) : fold c = referenceReplay c := by
  unfold fold referenceReplay
  rw [agreement]
  exact congrArg (View.mk _) (funext (fun t => lookup (publicSale t) (assets c)))

-- A narrowed response covers [walked + 1, reached]. The provider must
-- supply the canonical logs for that interval after deduplication.
def windowEnd (first width target : Nat) :=
  min (first + (width - 1)) target

theorem bounds (first width target : Nat) (ok : first ≤ target) :
    first ≤ windowEnd first width target ∧ windowEnd first width target ≤ target ∧
    windowEnd first width target - first < max 1 width := by
  unfold windowEnd
  omega

theorem clipped (first width target : Nat) (fits : target < 2^64) :
    min (min (first + (width - 1)) (2^64 - 1)) target = windowEnd first width target := by
  unfold windowEnd
  omega

-- ScanRange.after first increments an i64 cursor, then converts to u64.
-- The sentinel -1 starts at genesis. Reaching i64::MAX ends the walk.
def scanAfter (cursor : Int) (width target : Nat) : Option (Nat × Nat) :=
  let next := cursor + 1
  if next ≥ 2^63 ∨ next < 0 ∨ next.toNat > target then none
  else some (next.toNat, min (min (next.toNat + (width - 1)) (2^64 - 1)) target)

theorem scanAfterCorrect (cursor : Int) (width target : Nat) (fits : target < 2^64) :
    scanAfter cursor width target =
      if -1 ≤ cursor ∧ cursor < 2^63 - 1 ∧ cursor < (target : Int) then
        some ((cursor + 1).toNat, windowEnd (cursor + 1).toNat width target)
      else none := by
  unfold scanAfter
  simp only [clipped _ _ _ fits]
  split <;> split <;> first | rfl | omega

-- At a narrowed upper bound, trim all prior groups as well as the new
-- group. Membership treats identical duplicates as one log.
def trim {α : Type} (height : α → Nat) (upper : Nat) (xs : List α) :=
  xs.filter (fun x => decide (height x ≤ upper))

theorem mergeGroups {α : Type} (height : α → Nat) (old next : Nat)
    (xs ys : List α) (a b : α → Prop)
    (left : ∀ x, x ∈ xs ↔ a x ∧ height x ≤ old)
    (right : ∀ x, x ∈ ys ↔ b x ∧ height x ≤ next) (x : α) :
    x ∈ trim height (min old next) xs ++ trim height (min old next) ys ↔
      (a x ∨ b x) ∧ height x ≤ min old next := by
  simp only [List.mem_append, trim, List.mem_filter, decide_eq_true_eq, left, right]
  grind

-- Position is a numeric encoding of (block number, log index). Once two
-- streams have the same events, strict ordering fixes their sequence.
theorem normalized {α : Type} (pos : α → Nat) (xs ys : List α)
    (left : xs.Pairwise (fun x y => pos x < pos y))
    (right : ys.Pairwise (fun x y => pos x < pos y))
    (same : ∀ x, x ∈ xs ↔ x ∈ ys) : xs = ys := by
  induction xs generalizing ys with
  | nil => cases ys <;> simp_all <;> grind
  | cons x xs ih =>
    cases ys with
    | nil => simp_all <;> grind
    | cons y ys =>
      obtain ⟨hx, tx⟩ := List.pairwise_cons.mp left
      obtain ⟨hy, ty⟩ := List.pairwise_cons.mp right
      have eq : x = y := by
        apply Classical.byContradiction
        intro ne
        have h := (same x).mp (by simp)
        have k := (same y).mpr (by simp)
        exact Nat.lt_asymm (hx y ((List.mem_cons.mp k).resolve_left (Ne.symm ne)))
          (hy x ((List.mem_cons.mp h).resolve_left ne))
      subst y
      congr 1
      apply ih _ tx ty
      intro z
      by_cases e : z = x
      · subst z
        exact iff_of_false (fun h => Nat.lt_irrefl _ (hx _ h)) (fun h => Nat.lt_irrefl _ (hy _ h))
      · simpa [e] using same z

-- A normalized result cannot preserve two conflicting events. Silently
-- picking one would invalidate the membership premise of normalized.
theorem conflict {α : Type} (pos : α → Nat) (xs : List α) (a b : α)
    (ha : a ∈ xs) (hb : b ∈ xs) (collision : pos a = pos b) (different : a ≠ b) :
    ¬ ∃ ys : List α, ys.Pairwise (fun x y => pos x < pos y) ∧
      (∀ x, x ∈ xs → x ∈ ys) := by
  rintro ⟨ys, ordered, keeps⟩
  have unique : ∀ zs : List α, zs.Pairwise (fun x y => pos x < pos y) →
      a ∈ zs → b ∈ zs → False := by
    intro zs
    induction zs with
    | nil => simp
    | cons z zs ih =>
      intro sorted ina inb
      obtain ⟨head, tail⟩ := List.pairwise_cons.mp sorted
      rcases List.mem_cons.mp ina with rfl | ina <;>
        rcases List.mem_cons.mp inb with eq | inb
      · exact different eq.symm
      · have := head b inb
        omega
      · have := head a ina
        rw [← eq] at this
        omega
      · exact ih tail ina inb
  exact unique ys ordered (keeps a ha) (keeps b hb)

def extend (c log : Chain) (reached : Nat) :=
  log ++ (c.drop log.length).take (reached - log.length)

theorem contiguous (c log : Chain) (reached : Nat)
    (prefixOk : log = c.take log.length) (advances : log.length < reached) :
    extend c log reached = c.take reached := by
  unfold extend
  conv => lhs; arg 1; rw [prefixOk]
  rw [← List.take_add, Nat.add_sub_of_le (Nat.le_of_lt advances)]

-- The recovery SQL supplies candidates in descending height order. A
-- matching header certifies the entire prefix, assuming one canonical chain.
def choose (matchesAt : Nat → Bool) (xs : List Nat) :=
  (xs.find? matchesAt).getD 0

theorem newest (matchesAt : Nat → Bool) (xs : List Nat)
    (sorted : xs.Pairwise (· ≥ ·)) :
    (choose matchesAt xs = 0 ∨ matchesAt (choose matchesAt xs) = true) ∧
    ∀ n ∈ xs, matchesAt n = true → n ≤ choose matchesAt xs := by
  induction xs with
  | nil => simp [choose]
  | cons x xs ih =>
    obtain ⟨head, tail⟩ := List.pairwise_cons.mp sorted
    cases h : matchesAt x with
    | true =>
      simp [choose, h]
      exact fun n hn _ => head n hn
    | false =>
      obtain ⟨ok, greatest⟩ := ih tail
      simpa [choose, h] using And.intro ok greatest

-- One cursor key, one chain identity. Row writes are pending until an
-- atomic acknowledgement. The published view can lag a later walk.
structure State where
  chain : Chain
  log : Chain
  generation : Nat
  rows : View
  height : Nat
  pending : Bool
  published : Option Nat

def Valid (s : State) : Prop :=
  s.log = s.chain.take s.log.length ∧ s.height ≤ s.log.length ∧
  s.rows = fold (s.chain.take s.height) ∧
  (s.pending = false → s.published = some s.height)

def init (c : Chain) : State := ⟨c, [], 0, fold [], 0, true, none⟩

-- A commit by a worker is a transaction with a successful generation
-- check under the cursor lock. A lost race or interruption rolls back.
inductive Commit (s : State) : State → Prop
  | walk (r : Nat) (more : s.log.length < r) (safe : r ≤ s.chain.length) :
      Commit s {s with log := extend s.chain s.log r}
  | write : Commit s {s with rows := fold s.log, height := s.log.length, pending := true}
  | publish (done : s.height = s.log.length) :
      Commit s {s with published := some s.log.length, pending := false}
  | rewind (c : Chain) (k : Nat) (bounded : k ≤ s.log.length)
      (same : s.chain.take k = c.take k) :
      Commit s {s with chain := c, log := s.log.take k, rows := fold [], height := 0, pending := true, published := none}

-- A sound header match binds a height to a common prefix. Checkpoints
-- may be sparse, and no match forces a replay from deployment.
theorem recover (s : State) (c : Chain) (matchesAt : Nat → Bool) (xs : List Nat)
    (sorted : xs.Pairwise (· ≥ ·))
    (sound : ∀ k, matchesAt k = true → k ≤ s.log.length ∧ s.chain.take k = c.take k) :
    Commit s {s with chain := c, log := s.log.take (choose matchesAt xs),
                     rows := fold [], height := 0, pending := true, published := none} := by
  have h : choose matchesAt xs ≤ s.log.length ∧
      s.chain.take (choose matchesAt xs) = c.take (choose matchesAt xs) := by
    rcases (newest matchesAt xs sorted).1 with zero | hit
    · simp [zero]
    · exact sound _ hit
  exact Commit.rewind c _ h.1 h.2

theorem windowCommit (s : State) (width target r : Nat)
    (safe : target ≤ s.chain.length) (more : s.log.length < r)
    (covered : r ≤ windowEnd (s.log.length + 1) width target) :
    Commit s {s with log := extend s.chain s.log r} := by
  exact Commit.walk r more (Nat.le_trans (Nat.le_trans covered (Nat.min_le_right _ _)) safe)

def commit (s : State) (worker : Nat) (candidate : State) :=
  if worker = s.generation then candidate else s

theorem staleRollback (s candidate : State) (worker : Nat) (stale : worker < s.generation) :
    commit s worker candidate = s := by simp [commit, Nat.ne_of_lt stale]

theorem preserved {s t : State} (v : Valid s) (step : Commit s t) : Valid t := by
  obtain ⟨log, height, rows, ack⟩ := v
  cases step with
  | walk r more safe =>
    simp only [Valid, contiguous _ _ _ log more, List.length_take, Nat.min_eq_left safe]
    exact ⟨trivial, by omega, rows, ack⟩
  | write => exact ⟨log, Nat.le_refl _, congrArg fold log, by simp⟩
  | publish done => exact ⟨log, height, rows, fun _ => congrArg some done.symm⟩
  | rewind c k bounded same =>
    have h : s.log.take k = c.take k := by
      rw [log, List.take_take, Nat.min_eq_left bounded, same]
    simp [Valid, h]

inductive Reachable : State → Prop
  | initial (c : Chain) : Reachable (init c)
  | claim {s} : Reachable s → Reachable {s with generation := s.generation + 1}
  | crash {s} : Reachable s → Reachable s
  | transaction {s t} (worker : Nat) : Reachable s → Commit s t → Reachable (commit s worker t)

theorem invariant {s} (path : Reachable s) : Valid s := by
  induction path with
  | initial => simp [init, Valid]
  | claim _ ih | crash _ ih => exact ih
  | transaction worker _ step ih =>
    unfold commit
    split
    · exact preserved ih step
    · exact ih

-- Every reachable prefix admits a successful fold and acknowledgement.
theorem canPublish (s : State) (path : Reachable s) :
    ∃ t, Reachable t ∧ t.chain = s.chain ∧ t.published = some s.log.length ∧
      t.pending = false := by
  let w := {s with rows := fold s.log, height := s.log.length, pending := true}
  have written : Reachable w := by
    simpa [commit, w] using Reachable.transaction s.generation path Commit.write
  have done := Reachable.transaction w.generation written (Commit.publish (show w.height = w.log.length from rfl))
  exact ⟨_, done, by simp [commit, w]⟩

theorem published_index_correct (s : State) (path : Reachable s) (h : Nat)
    (published : s.published = some h) (acknowledged : s.pending = false) :
    h ≤ s.log.length ∧ s.rows = referenceReplay (s.chain.take h) := by
  obtain ⟨_, covered, correct, ack⟩ := invariant path
  have eq := Option.some.inj (published.symm.trans (ack acknowledged))
  subst h
  exact ⟨covered, correct.trans (foldCorrect _)⟩

end Protocol
#print axioms Protocol.bounds
#print axioms Protocol.clipped
#print axioms Protocol.scanAfterCorrect
#print axioms Protocol.mergeGroups
#print axioms Protocol.normalized
#print axioms Protocol.conflict
#print axioms Protocol.newest
#print axioms Protocol.recover
#print axioms Protocol.windowCommit
#print axioms Protocol.canPublish
#print axioms Protocol.staleRollback
#print axioms Protocol.published_index_correct
