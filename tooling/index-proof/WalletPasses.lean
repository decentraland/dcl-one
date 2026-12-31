import Std

/-!
The passes of the CreditUsed index (`UsageIndex::run_pass`) over the uses read
and not settled. Any process may run any pass; a pass may settle any part of what
it reaches, and may stop at any use.

* `noneSkipped`: after any passes, the next one of any process starts below every
  use read and not settled.
* `nextFold`: a pass settles each use it reaches that can be paid, keeps the rest
  for the next pass, and leaves the cursor where it is. A use that never can be
  paid is tried by every pass and holds back no other credit's. A later use of
  the same credit waits behind it, so `pays` is false for that one too.

Assumed: a use the first read left out is stored only from the last `reread`
blocks up to the cursor (the guard of `Event.found`); a replay, which moves the
cursor back, comes with a restart of every process. Only a use `CANDIDATES_SQL`
returns is one here: of the cursor's manager and of a credit this node signed.
-/
namespace WalletPasses

structure Log where
  block : Int
  index : Nat
  deriving DecidableEq

/-- `last` and `folded` are `last_block` and `folded_block` of the cursor's row,
`mark p` is `settled_through` in the memory of process `p`. -/
structure Index where
  last : Int := -1
  folded : Option Int := none
  owed : List Log := []
  mark : Nat → Int := fun _ => -1

-- REREAD_BLOCKS
def reread : Int := 128

-- `since`, the block a fold starts after
def start (folded : Option Int) (mark target : Int) : Int :=
  max (-1) (min target (match folded with
    | none => -1
    | some block => min (block - reread) mark))

-- `settled_through` when a fold returns: below the first use left
def next (target : Int) : List Log → Int
  | [] => target - reread
  | l :: left => min (l.block - 1) (next target left)

def tries (s : Index) (p : Nat) (target : Int) (l : Log) : Bool :=
  decide (start s.folded (s.mark p) target < l.block ∧ l.block ≤ target)

inductive Event where
  /-- New blocks, stored with the cursor's advance. -/
  | window (upto : Int) (logs : List Log)
  /-- A use found when the last blocks are read again. -/
  | found (log : Log)
  /-- The fold of process `p`, over the uses it `reaches`. One that stops at an
  error, or loses its lease, keeps what it settled and does not return. -/
  | fold (p : Nat) (target : Int) (pays reaches : Log → Bool) (returns : Bool)
  -- mark_folded
  | publish (target : Int)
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
  | .fold p target pays reaches returns =>
    if -1 ≤ target ∧ target ≤ s.last then
      let reached := s.owed.filter fun l => tries s p target l && reaches l
      -- the mark comes from what the pass reached, so only one that returned,
      -- and so reached all it tries, may store it
      let whole := returns && s.owed.all fun l => !tries s p target l || reaches l
      { s with
        owed := s.owed.filter fun l => !(tries s p target l && reaches l && pays l)
        mark := fun q =>
          if q = p ∧ whole then next target (reached.filter (!pays ·)) else s.mark q }
    else s
  | .publish target => if target = s.last then { s with folded := some target } else s
  | .restart p => { s with mark := fun q => if q = p then -1 else s.mark q }
  | .replay start =>
    if 0 ≤ start then
      { s with last := min s.last (start - 1), folded := none, mark := fun _ => -1 }
    else s

def run (events : List Event) : Index := events.foldl step {}

theorem nextBelow (target : Int) (left : List Log) :
    next target left ≤ target - reread ∧ ∀ l ∈ left, next target left < l.block := by
  induction left with
  | nil => simp [next]
  | cons a as ih =>
    refine ⟨by simp only [next]; omega, fun l hl => ?_⟩
    simp only [next]
    rcases List.mem_cons.mp hl with rfl | hl
    · omega
    · have := ih.2 l hl; omega

theorem startBelow {folded : Option Int} {mark target block : Int} (chain : 0 ≤ block)
    (below : mark < block) : start folded mark target < block := by
  unfold start
  split <;> omega

/-- What a process remembers is below every use not settled, whichever process
read it, and below the blocks that can still gain one. -/
structure Kept (s : Index) : Prop where
  cursor : -1 ≤ s.last
  owed : ∀ l ∈ s.owed, 0 ≤ l.block ∧ ∀ p, s.mark p < l.block
  recent : ∀ p, s.mark p ≤ -1 ∨ s.mark p ≤ s.last - reread

theorem keptStep {s : Index} (h : Kept s) (e : Event) : Kept (step s e) := by
  obtain ⟨cursor, owed, recent⟩ := h
  have wide : (0 : Int) ≤ reread := by decide
  cases e <;> simp only [step] <;> (try split) <;> try exact ⟨cursor, owed, recent⟩
  case window upto logs _ =>
    refine ⟨by simp only; omega, fun l hl => ?_, fun p => ?_⟩
    · simp at hl
      rcases hl with hl | hl
      · exact owed l hl
      · exact ⟨by omega, fun p => by have := recent p; simp only; omega⟩
    · have := recent p; simp only; omega
  case found l _ =>
    refine ⟨cursor, fun m hm => ?_, recent⟩
    simp at hm
    rcases hm with hm | rfl
    · exact owed m hm
    · exact ⟨by omega, fun p => by have := recent p; simp only; omega⟩
  case fold p target pays reaches returns _ =>
    have fresh := nextBelow target
      ((s.owed.filter fun l => tries s p target l && reaches l).filter (!pays ·))
    refine ⟨cursor, fun l hl => ?_, fun q => ?_⟩
    · obtain ⟨mem, left⟩ := List.mem_filter.mp hl
      refine ⟨(owed l mem).1, fun q => ?_⟩
      simp only
      split
      · rename_i on
        by_cases tried : tries s p target l = true
        · have all := on.2
          simp only [Bool.and_eq_true, List.all_eq_true] at all
          have got := all.2 l mem
          simp only [tried, Bool.not_true, Bool.false_or] at got
          exact fresh.2 l (by simp [mem, tried, got] at left ⊢; exact left)
        · have := startBelow (folded := s.folded) (target := target) (owed l mem).1
            ((owed l mem).2 p)
          simp [tries, this] at tried
          omega
      · exact (owed l mem).2 q
    · simp only
      split
      · omega
      · exact recent q
  case restart p =>
    refine ⟨cursor, fun l hl => ⟨(owed l hl).1, fun q => ?_⟩, fun q => ?_⟩ <;> simp only <;> split
    · have := (owed l hl).1; omega
    · exact (owed l hl).2 q
    · omega
    · exact recent q
  case replay start _ =>
    exact ⟨by simp only; omega, fun l hl =>
      ⟨(owed l hl).1, fun _ => by have := (owed l hl).1; simp only; omega⟩,
      fun _ => by simp⟩

theorem kept (events : List Event) : Kept (run events) := by
  unfold run
  have base : Kept {} := ⟨by decide, by simp, by simp⟩
  generalize ({} : Index) = s at base ⊢
  induction events generalizing s with
  | nil => exact base
  | cons e es ih => exact ih _ (keptStep base e)

theorem noneSkipped (events : List Event) (p : Nat) (target : Int) :
    let s := run events
    ∀ l ∈ s.owed, start s.folded (s.mark p) target < l.block :=
  fun l hl => startBelow ((kept events).owed l hl).1 (((kept events).owed l hl).2 p)

theorem nextFold (events : List Event) (p : Nat) (target : Int) (pays reaches : Log → Bool)
    (returns : Bool) (read : target ≤ (run events).last) :
    let s := run events
    let t := step s (.fold p target pays reaches returns)
    t.last = s.last ∧ ∀ l ∈ s.owed, l.block ≤ target → reaches l = true →
      (l ∈ t.owed ↔ pays l = false) := by
  intro s t
  refine ⟨by simp only [t, step]; split <;> rfl, fun l hl below reached => ?_⟩
  have start := noneSkipped events p target l hl
  have chain := ((kept events).owed l hl).1
  have fits : -1 ≤ target ∧ target ≤ s.last := ⟨by omega, read⟩
  have tried : tries s p target l = true := by simp [tries, below, s, start]
  simp [t, step, fits, hl, tried, reached]

/-! ## The rule before `settled_through`, and a mark without its margin -/

def all : Log → Bool := fun _ => true

-- A debit refused in block 1,000, and the fold published at 2,000.
theorem publishedRuleSkips :
    let s := run [.window 2000 [⟨1000, 0⟩], .fold 0 2000 (fun _ => false) all true, .publish 2000]
    s.owed = [⟨1000, 0⟩] ∧ max (2000 - reread) 0 = 1872 ∧
      start s.folded (s.mark 0) 2010 = 999 := by decide

-- A use in block 1,990 found after process 0 folded at 2,000, and refused in the
-- fold that process 1 publishes at 2,200. Process 0 still starts below it; with
-- 2,000 itself as its mark it would not.
theorem marginNeeded :
    let s := run [.window 2000 [], .fold 0 2000 (fun _ => true) all true, .publish 2000,
      .found ⟨1990, 0⟩, .window 2200 [], .fold 1 2200 (fun _ => false) all true, .publish 2200]
    s.owed = [⟨1990, 0⟩] ∧ start s.folded (s.mark 0) 2210 = 1872 ∧
      start s.folded 2000 2210 = 2000 := by decide

end WalletPasses

#print axioms WalletPasses.noneSkipped
#print axioms WalletPasses.nextFold
#print axioms WalletPasses.publishedRuleSkips
#print axioms WalletPasses.marginNeeded
