import Std

/-!
The passes of the CreditUsed index (`UsageIndex::run_pass`) over the uses read
and not settled. A pass runs under the job's lease; it may settle any part of what
it reaches, and may stop at any use.

* `noneSkipped`: after any passes, the next one of the process that holds the lease
  tries every use read and not settled, up to its block.
* `nextFold`: a pass settles each use it reaches that can be paid, keeps the rest
  for the next pass, and leaves the cursor where it is. A use that never can be
  paid is tried by every pass. A later debit of the same wallet waits behind it, so
  `pays` is false for that one too; it holds back no other wallet's.
* `otherLease`, `keysNeeded`, `marginNeeded`, `behindTheFold`: what is skipped when
  a pass trusts what it remembers from another lease, forgets the uses left below
  the fold, starts at the fold itself, or remembers what it left after it ended far
  below the fold.

Waiting for #6384: the keys a pass remembers, the lease they belong to, and when
it remembers none.

Assumed: a use the first read left out is stored only from the last `reread`
blocks up to the cursor (the guard of `Event.found`). Only a use `candidates_sql`
returns is one here: of the cursor's manager and of a credit this node signed.
-/
namespace WalletPasses

structure Log where
  block : Int
  index : Nat
  deriving DecidableEq

/-- `last` and `folded` are `last_block` and `folded_block` of the cursor's row, and
`owed` the uses read and not settled. Process `holder` has the lease, for the
`generation`th time it was taken. `known p` is `UsageIndex::owed` in the memory of
process `p`: the lease of its last fold and the uses that one left, if it read all
the blocks that the next one does not. -/
structure Index where
  last : Int := -1
  folded : Option Int := none
  owed : List Log := []
  generation : Nat := 0
  holder : Nat := 0
  known : Nat → Option (Nat × List Log) := fun _ => none

-- REREAD_BLOCKS
def reread : Int := 128

-- The uses a fold reads by their keys, and the block after which it reads all.
def reads (s : Index) (p : Nat) (target : Int) : List Log × Int :=
  match s.known p, s.folded with
  | some (generation, left), some folded =>
    if generation = s.generation then (left, max (-1) (min (folded - reread) target)) else ([], -1)
  | _, _ => ([], -1)

-- Whether a fold to `target` reads, or knows, all up to where the next one starts.
def complete (s : Index) (target : Int) : Bool :=
  s.folded.all fun block => block - reread ≤ target

def tries (s : Index) (p : Nat) (target : Int) (l : Log) : Bool :=
  let (left, since) := reads s p target
  decide (l.block ≤ target) && (decide (since < l.block) || left.contains l)

inductive Event where
  /-- New blocks, stored with the cursor's advance. -/
  | window (upto : Int) (logs : List Log)
  /-- A use found when the last blocks are read again. -/
  | found (log : Log)
  /-- The fold of process `p`, over the uses it `reaches`. One that stops at an
  error, or loses its lease, keeps what it settled and does not return. One that
  returns can publish (`mark_folded`). -/
  | fold (p : Nat) (target : Int) (pays reaches : Log → Bool) (returns publishes : Bool)
  /-- Process `p` takes the lease. -/
  | lease (p : Nat)
  | restart (p : Nat)
  -- begin_replay
  | replay (start : Int)

def step (s : Index) : Event → Index
  | .window upto logs =>
    if s.last < upto then
      { s with last := upto
               owed := s.owed ++ logs.filter fun l => decide (s.last < l.block ∧ l.block ≤ upto) }
    else s
  | .found l =>
    if s.last - reread < l.block ∧ 0 ≤ l.block ∧ l.block ≤ s.last then
      { s with owed := s.owed ++ [l] }
    else s
  | .fold p target pays reaches returns publishes =>
    if p = s.holder ∧ target ≤ s.last then
      let left := s.owed.filter fun l => !(tries s p target l && reaches l && pays l)
      let whole := returns && s.owed.all fun l => !tries s p target l || reaches l
      { s with
        owed := left
        known := fun q =>
          if q = p ∧ whole then
            if complete s target then some (s.generation, left.filter (tries s p target)) else none
          else s.known q
        folded := if whole && publishes && target = s.last then some target else s.folded }
    else s
  | .lease p => { s with holder := p, generation := s.generation + 1 }
  | .restart p => { s with known := fun q => if q = p then none else s.known q }
  | .replay start =>
    if 0 ≤ start then { s with last := min s.last (start - 1), folded := none } else s

def run (events : List Event) : Index := events.foldl step {}

/-- What a process remembers from the lease in force has every use not settled in
the blocks that its next fold does not read whole. -/
structure Kept (s : Index) : Prop where
  cursor : -1 ≤ s.last ∧ ∀ block, s.folded = some block → block ≤ s.last
  chain : ∀ l ∈ s.owed, 0 ≤ l.block
  leases : ∀ p generation left, s.known p = some (generation, left) →
    generation ≤ s.generation ∧ (generation = s.generation → p = s.holder)
  remembered : ∀ p left block, s.known p = some (s.generation, left) → s.folded = some block →
    ∀ l ∈ s.owed, l.block ≤ block - reread → l ∈ left

theorem Kept.tries {s : Index} (h : Kept s) {l : Log} (mem : l ∈ s.owed) {target : Int}
    (below : l.block ≤ target) (p : Nat) : tries s p target l = true := by
  have chain := h.chain l mem
  have early : (-1 : Int) < l.block := by omega
  cases hk : s.known p with
  | none => simp [WalletPasses.tries, reads, hk, below, early]
  | some k =>
    obtain ⟨generation, left⟩ := k
    cases hf : s.folded with
    | none => simp [WalletPasses.tries, reads, hk, hf, below, early]
    | some block =>
      by_cases same : generation = s.generation
      · subst same
        have := h.remembered p left block hk hf l mem
        by_cases old : l.block ≤ block - reread
        · simp [WalletPasses.tries, reads, hk, hf, below, this old]
        · simp only [WalletPasses.tries, reads, hk, hf, ite_true, below, decide_true,
            Bool.true_and, Bool.or_eq_true, decide_eq_true_eq]
          omega
      · simp [WalletPasses.tries, reads, hk, hf, same, below, early]

theorem keptStep {s : Index} (h : Kept s) (e : Event) : Kept (step s e) := by
  have wide : (0 : Int) ≤ reread := by decide
  have all := @h.tries
  obtain ⟨cursor, chain, leases, remembered⟩ := h
  cases e <;> simp only [step] <;> (try split) <;> try exact ⟨cursor, chain, leases, remembered⟩
  case window upto logs _ =>
    refine ⟨⟨by simp only; omega, fun b hb => ?_⟩, fun l hl => ?_, leases,
      fun p left b hk hb l hl old => ?_⟩
    · have := cursor.2 b hb; simp only; omega
    · simp at hl
      exact hl.elim (chain l) fun _ => by omega
    · have := cursor.2 b hb
      simp at hl
      exact hl.elim (remembered p left b hk hb l · old) fun _ => by omega
  case found l _ =>
    refine ⟨cursor, fun m hm => ?_, leases, fun p left b hk hb m hm old => ?_⟩
    · simp at hm
      exact hm.elim (chain m) fun e => by subst e; omega
    · have := cursor.2 b hb
      simp at hm
      exact hm.elim (remembered p left b hk hb m · old) fun e => by subst e; omega
  case fold p target pays reaches returns publishes on =>
    obtain ⟨holds, read⟩ := on
    have kept : ∀ l ∈ s.owed.filter (fun l => !(tries s p target l && reaches l && pays l)),
        l ∈ s.owed := fun l hl => (List.mem_filter.mp hl).1
    refine ⟨⟨cursor.1, fun b hb => ?_⟩, fun l hl => chain l (kept l hl), fun q g left hk => ?_,
      fun q left b hk hb l hl old => ?_⟩
    · simp only at hb
      split at hb
      · simp at hb; simp only; omega
      · exact cursor.2 b hb
    · simp only at hk
      split at hk
      · rename_i yes
        split at hk <;> simp at hk
        exact ⟨by simp only; omega, fun _ => yes.1.trans holds⟩
      · exact leases q g left hk
    · simp only at hk hb hl
      split at hk
      · split at hk <;> simp at hk
        rename_i near
        have below : l.block ≤ target := by
          split at hb
          · simp at hb; omega
          · simp only [complete, hb, Option.all_some, decide_eq_true_eq] at near; omega
        subst hk
        have tried := all (kept l hl) below p
        grind
      · rename_i no
        have holder := (leases q _ left hk).2 rfl
        have part : ¬ (returns && s.owed.all fun l => !tries s p target l || reaches l) = true :=
          fun w => no ⟨holder.trans holds.symm, w⟩
        rw [ite_eq_right (by simp only [Bool.and_eq_true]; exact fun w => part (by
          simpa using w.1.1))] at hb
        exact remembered q left b hk hb l (kept l hl) old
  case lease p =>
    refine ⟨cursor, chain, fun q g left hk => ?_, fun q left b hk => ?_⟩
    · have := (leases q g left hk).1
      exact ⟨by simp only; omega, fun e => by simp only at e; omega⟩
    · have := (leases q _ left hk).1; simp only at this; omega
  case restart p =>
    have same : ∀ q k, (if q = p then none else s.known q) = some k → s.known q = some k := by
      intro q k hk; split at hk <;> simp_all
    exact ⟨cursor, chain, fun q g left hk => leases q g left (same q _ hk),
      fun q left b hk => remembered q left b (same q _ hk)⟩
  case replay start _ =>
    exact ⟨⟨by simp only; omega, by simp⟩, chain, leases, by simp⟩

theorem kept (events : List Event) : Kept (run events) := by
  unfold run
  have base : Kept {} := ⟨⟨by decide, by simp⟩, by simp, by simp, by simp⟩
  generalize ({} : Index) = s at base ⊢
  induction events generalizing s with
  | nil => exact base
  | cons e es ih => exact ih _ (keptStep base e)

theorem noneSkipped (events : List Event) (p : Nat) (target : Int) :
    let s := run events
    ∀ l ∈ s.owed, l.block ≤ target → tries s p target l = true :=
  fun _ hl below => (kept events).tries hl below p

theorem nextFold (events : List Event) (target : Int) (pays reaches : Log → Bool)
    (returns publishes : Bool) :
    let s := run events
    let t := step s (.fold s.holder target pays reaches returns publishes)
    target ≤ s.last → t.last = s.last ∧ ∀ l ∈ s.owed, l.block ≤ target → reaches l = true →
      (l ∈ t.owed ↔ pays l = false) := by
  intro s t read
  refine ⟨by simp only [t, step]; split <;> rfl, fun l hl below reached => ?_⟩
  have tried : tries s s.holder target l = true := noneSkipped events s.holder target l hl below
  simp [t, step, read, hl, reached, tried]

/-! ## What is skipped without each rule -/

def all : Log → Bool := fun _ => true
def none' : Log → Bool := fun _ => false

-- A debit refused in block 1,000, and its fold published at 2,000.
theorem keysNeeded :
    let s := run [.window 2000 [⟨1000, 0⟩], .fold 0 2000 none' all true true]
    s.owed = [⟨1000, 0⟩] ∧ reads s 0 2010 = ([⟨1000, 0⟩], 1872) := by decide

-- Process 1 replays, finds a use of block 1,500 and cannot debit it. Process 0
-- then folds again, and would skip it if what it remembers were of this lease.
theorem otherLease :
    let s := run [.window 2000 [], .fold 0 2000 all all true true, .lease 1, .replay 1000,
      .window 2100 [⟨1500, 0⟩], .fold 1 2100 none' all true true, .lease 0]
    s.owed = [⟨1500, 0⟩] ∧ tries s 0 2110 ⟨1500, 0⟩ = true ∧
      tries { s with generation := 0 } 0 2110 ⟨1500, 0⟩ = false := by decide

-- A use of block 1,990 that the pass at 2,000 missed: the next fold starts below
-- it, and would not at 2,000 itself.
theorem marginNeeded :
    let s := run [.window 2000 [], .fold 0 2000 all all true true, .found ⟨1990, 0⟩]
    s.owed = [⟨1990, 0⟩] ∧ reads s 0 2010 = ([], 1872) := by decide

-- A fold to 1,700, after one published at 2,000, leaves the use of block 1,800
-- untried. The next fold would skip it if the process remembered what that one left.
theorem behindTheFold :
    let folds := [.window 2000 [⟨1800, 0⟩], .fold 0 2000 none' all true true]
    let s := run (folds ++ [.fold 0 1700 none' all true true])
    let left := s.owed.filter (tries (run folds) 0 1700)
    tries s 0 2100 ⟨1800, 0⟩ = true ∧
      tries { s with known := fun _ => some (s.generation, left) } 0 2100 ⟨1800, 0⟩ = false := by
  decide

end WalletPasses

#print axioms WalletPasses.noneSkipped
#print axioms WalletPasses.nextFold
#print axioms WalletPasses.keysNeeded
#print axioms WalletPasses.otherLease
#print axioms WalletPasses.marginNeeded
#print axioms WalletPasses.behindTheFold
