-- archiveComplete: a complete archive marker means every old block's logs are
--   stored. Estates skip a log they cannot decode, as the forward walk does.
-- progressKept: windows and rewinds lose no progress that a marker which
--   explains the cursor had proved, and the marker goes on explaining it.
-- reviewedFromLogs: the registry repair is done only when a log on the chain
--   matched each row it had to classify. reviewKept: no pass loses a
--   classified row.
--
-- Waiting for #6268: archive_repair.rs, one marker for both repairs, and its check
--   that the endpoint keeps the logs where a window starts (Sure asks for more).
-- Waiting for #6259: the match of a registry row to a log by its block's time.
--
-- Assumed:
-- * an archive window has every matching log up to its end (Sure);
-- * while a marker is there, a release without the archive never stops exactly
--   at the marker's block and hash with its count of rewinds (Sure);
-- * an archive window is one step (Move). The last one of the bids commits its
--   logs first, and its position once the bids are folded again.
namespace Repairs

-- archive_repair.rs. A block is its height and hash, and hash 0 is none. The
-- row of shop.worker_progress: position, ceiling, key_position (the hash
-- there and the cursor's reorg_rewinds) and key_ceiling (the cursor block).
abbrev Point := Int × Nat

structure Marker where
  (position ceiling : Int)
  (prior rewinds : Nat)
  seen : Point
  deriving DecidableEq

def Marker.explains (m : Marker) (cursor : Point) (rewinds : Nat) : Bool :=
  decide (m.seen = cursor ∧ m.rewinds = rewinds)

-- Archive::record: only a marker that explains the cursor keeps its progress.
def record (deployed : Int) (rewinds : Nat) (old : Option Marker) (previous next : Point) :
    Marker :=
  let anew := ⟨min (deployed - 1) (max previous.1 0), max previous.1 0, 0, rewinds, next⟩
  match old with
  | some m => if m.explains previous rewinds then { m with seen := next } else anew
  | none => anew

-- Archive::rewind, before the cursor moves to the checkpoint `to`.
def Marker.rewind (m : Marker) (cursor : Point) (rewinds : Nat) (to : Int) (kept : Nat) :
    Marker :=
  if m.explains cursor rewinds then
    ⟨min m.position (max to 0), min m.ceiling (max to 0), if m.position ≤ to then m.prior else 0,
      rewinds + 1, (to, kept)⟩
  else m

-- ethereum_bid_history::complete_on.
def Marker.complete (m : Marker) (cursor : Point) (rewinds : Nat) : Bool :=
  m.explains cursor rewinds && decide (m.ceiling ≤ m.position)

-- `has n`: the archive's logs of block n are stored.
structure Archive where
  cursor : Point
  rewinds : Nat
  marker : Option Marker
  has : Int → Bool

-- A forward window, a rewind or a rebuild (which counts no rewind), by a
-- release with the archive (`ours`) or by one that moves the cursor alone;
-- Archive::owed without a marker that explains the cursor; and a window of the
-- archive that ends at `reached`, where `served` says it had every log.
inductive Move where
  | forward (ours : Bool) (to : Point)
  | rewind (ours : Bool) (to : Point)
  | rebuild (ours : Bool)
  | reopen
  | window (reached : Int) (hash : Nat) (served : Bool)

def move (start deployed : Int) (a : Archive) : Move → Archive
  | .forward ours to =>
    if a.cursor.1 < to.1 then
      { a with cursor := to,
               marker := if ours then some (record deployed a.rewinds a.marker a.cursor to)
                         else a.marker,
               has := fun n => a.has n || (ours && decide (a.cursor.1 < n ∧ n ≤ to.1)) }
    else a
  | .rewind ours to =>
    if start - 1 ≤ to.1 ∧ to.1 ≤ a.cursor.1 then
      ⟨to, a.rewinds + 1, if ours then a.marker.map (·.rewind a.cursor a.rewinds to.1 to.2)
        else a.marker, fun n => a.has n && decide (n ≤ to.1)⟩
    else a
  | .rebuild ours =>
    ⟨(start - 1, 0), a.rewinds, if ours then a.marker.map (·.rewind a.cursor a.rewinds (start - 1) 0)
      else a.marker, fun n => a.has n && decide (n ≤ start - 1)⟩
  | .reopen => { a with marker := some (record deployed a.rewinds a.marker a.cursor a.cursor) }
  | .window reached hash served =>
    match a.marker with
    | some m =>
      if m.explains a.cursor a.rewinds ∧ m.position ≤ reached ∧ reached ≤ m.ceiling then
        { a with marker := some { m with position := reached, prior := hash },
                 has := fun n => a.has n || (served && decide (m.position < n ∧ n ≤ reached)) }
      else a
    | none => a

-- An archive window has every log of its blocks. A rebuild counts no rewind, so
-- a marker it did not explain can stay ahead of the cursor with the same count:
-- a release without the archive must not stop where that marker would explain it.
def Sure (a : Archive) : Move → Prop
  | .window _ _ served => served = true
  | .forward ours to =>
    ∀ m, a.marker = some m → m.rewinds = a.rewinds → m.seen = to → ours = true
  | _ => True

inductive Repaired (start deployed : Int) : Archive → Prop where
  | begin (cursor : Point) (rewinds : Nat) (has : Int → Bool) : start - 1 ≤ cursor.1 →
      Repaired start deployed ⟨cursor, rewinds, none, has⟩
  | step (a : Archive) (m : Move) : Repaired start deployed a → Sure a m →
      Repaired start deployed (move start deployed a m)

variable {start deployed : Int} {a : Archive} {m : Marker}

-- While a marker explains the cursor, all but (position, ceiling] is stored up
-- to it. Below the start of the walk that holds for any marker.
theorem accounted (path : Repaired start deployed a) : start - 1 ≤ a.cursor.1 ∧
    ∀ m, a.marker = some m →
      m.rewinds ≤ a.rewinds + 1 ∧ (m.rewinds = a.rewinds + 1 → m.seen.1 = start - 1) ∧
      start - 1 ≤ m.seen.1 ∧
      (∀ n, deployed ≤ n → n ≤ start - 1 → n ≤ m.position ∨ m.ceiling < n → a.has n = true) ∧
      (m.explains a.cursor a.rewinds = true →
        ∀ n, deployed ≤ n → n ≤ a.cursor.1 → n ≤ m.position ∨ m.ceiling < n → a.has n = true) := by
  induction path with
  | begin _ _ _ low => exact ⟨low, by simp⟩
  | step a c _ sure ih =>
    obtain ⟨⟨block, hash⟩, rewinds, _ | ⟨position, ceiling, prior, count, seen, tip⟩, has⟩ := a
    · cases c <;> grind [move, record, Marker.explains]
    · obtain ⟨low, marks⟩ := ih
      obtain ⟨next, reset, above, before, whole⟩ := marks _ rfl
      clear marks
      simp only at low next reset above before whole
      by_cases ex : (Marker.mk position ceiling prior count (seen, tip)).explains
          (block, hash) rewinds = true
      all_goals cases c with
      | forward ours to | rewind ours to | rebuild ours =>
        cases ours <;> simp only [move, record, Marker.rewind, Option.map, ex, ite_true,
          Bool.false_eq_true, ite_false] <;> grind [Marker.explains, Sure]
      | reopen =>
        simp only [move, record, ex, ite_true, Bool.false_eq_true, ite_false]
        grind [Marker.explains]
      | window reached hash served =>
        simp only [move, ex, true_and, Bool.false_eq_true, false_and, ite_false]
        first | split <;> grind [Marker.explains, Sure] | grind [Marker.explains]

theorem archiveComplete (path : Repaired start deployed a) (row : a.marker = some m)
    (complete : m.complete a.cursor a.rewinds = true) (n : Int)
    (low : deployed ≤ n) (high : n ≤ a.cursor.1) : a.has n = true := by
  have := (accounted path).2 m row
  grind [Marker.complete, Marker.explains]

theorem progressKept (row : a.marker = some m) (ex : m.explains a.cursor a.rewinds = true)
    (to : Point) (reached : Int) (hash : Nat) (served : Bool) :
    (∃ k, (move start deployed a (.forward true to)).marker = some k ∧
      k.explains (move start deployed a (.forward true to)).cursor
        (move start deployed a (.forward true to)).rewinds = true ∧
      k.position = m.position ∧ k.ceiling = m.ceiling) ∧
    (∃ k, (move start deployed a (.window reached hash served)).marker = some k ∧
      k.explains (move start deployed a (.window reached hash served)).cursor
        (move start deployed a (.window reached hash served)).rewinds = true ∧
      m.position ≤ k.position ∧ k.ceiling = m.ceiling) ∧
    (∃ k, (move start deployed a (.rewind true to)).marker = some k ∧
      k.explains (move start deployed a (.rewind true to)).cursor
        (move start deployed a (.rewind true to)).rewinds = true ∧
      min m.position (max to.1 0) ≤ k.position ∧ k.ceiling ≤ m.ceiling) := by
  refine ⟨?_, ?_, ?_⟩ <;> grind [move, record, Marker.rewind, Marker.explains]

-- A rule that keeps a marker which does not explain the cursor would call the
-- archive complete without blocks 22 to 30, which a release without the archive
-- passed. The production rule opens the archive again.
theorem unexplainedKept :
    let a := [.forward true (21, 21), .window 20 20 true, .forward false (30, 30)].foldl
      (move 1 10) ⟨(20, 20), 0, none, fun _ => false⟩
    let b := move 1 10 a (.forward true (40, 40))
    b.has 25 = false ∧ b.marker.any (·.complete b.cursor b.rewinds) = false ∧
    a.marker.any (fun m => { m with seen := (40, 40) }.complete b.cursor b.rewinds) = true := by
  decide

-- third_party_registry_repair.rs. `review` is is_review, none for NULL.
structure Row where
  (block index id time : Nat)
  review : Option Bool
  deriving DecidableEq

-- A decoded log with its block's time. `onChain`: the header at its height has
-- its block hash.
structure Found where
  (block index id time : Nat)
  (review onChain : Bool)
  deriving DecidableEq

def Row.same (r : Row) (f : Found) : Bool :=
  r.block == f.block && r.index == f.index && r.id == f.id && r.time == f.time

def Row.pending (lower upper : Nat) (r : Row) : Bool :=
  r.review.isNone && decide (lower ≤ r.block ∧ r.block ≤ upper)

def Row.fill (lower upper : Nat) (found : List Found) (r : Row) : Row :=
  if r.pending lower upper then { r with review := (found.find? r.same).map Found.review } else r

-- One pass over [lower, reached]: the updated rows, none when it rolls back.
def classify (lower reached : Nat) (found : List Found) (rows : List Row) : Option (List Row) :=
  let next := rows.map (Row.fill lower reached found)
  if found.all Found.onChain && !next.any (Row.pending lower reached) then some next else none

-- backfill_reviews starts at the first NULL row up to the published block.
def first (tip : Nat) (rows : List Row) : Option Nat :=
  ((rows.filter (Row.pending 0 tip)).map Row.block).min?

def pass (tip : Nat) (rows : List Row) (p : Nat × List Found) : List Row :=
  match first tip rows with
  | none => rows
  | some lower => (classify lower p.1 p.2 rows).getD rows

-- historical::reviewed_position serves a block when no row up to it is NULL.
def reviewed (tip : Nat) (rows : List Row) : Bool := !rows.any (Row.pending 0 tip)

theorem reviewedFromLogs {tip : Nat} {rows : List Row} (ps : List (Nat × List Found))
    (done : reviewed tip (ps.foldl (pass tip) rows) = true) :
    ∀ r ∈ ps.foldl (pass tip) rows, r.block ≤ tip → r ∈ rows ∧ r.review.isSome = true ∨
      ∃ f ∈ ps.flatMap (·.2), f.onChain = true ∧ r.same f = true ∧ r.review = some f.review := by
  have one : ∀ (rows : List Row) p, ∀ r ∈ pass tip rows p, r ∈ rows ∨ r.review = none ∨
      ∃ f ∈ p.2, f.onChain = true ∧ r.same f = true ∧ r.review = some f.review := by
    intro rows p r mem
    have : ∀ lower (o : Row), o.fill lower p.1 p.2 = o ∨ (o.fill lower p.1 p.2).review = none ∨
        ∃ f ∈ p.2, (o.fill lower p.1 p.2).same f = true ∧
          (o.fill lower p.1 p.2).review = some f.review := by
      intro lower o
      cases eq : p.2.find? o.same <;>
        grind [Row.fill, Row.same, List.mem_of_find?_eq_some]
    grind [pass, classify]
  have all : ∀ (ps : List (Nat × List Found)) (rows : List Row),
      ∀ r ∈ ps.foldl (pass tip) rows, r ∈ rows ∨ r.review = none ∨
        ∃ f ∈ ps.flatMap (·.2), f.onChain = true ∧ r.same f = true ∧ r.review = some f.review := by
    intro ps
    induction ps with
    | nil => exact fun _ _ mem => .inl mem
    | cons p ps ih =>
      intro rows r mem
      have := ih _ r mem
      have := one rows p r
      grind
  intro r mem upto
  have := all ps rows r mem
  grind [reviewed, Row.pending]

theorem reviewKept (tip : Nat) (p : Nat × List Found) (rows : List Row) (r : Row)
    (mem : r ∈ rows) (known : r.review.isSome = true) : r ∈ pass tip rows p := by
  have : ∀ lower, r.fill lower p.1 p.2 = r := by
    cases eq : r.review <;> grind [Row.fill, Row.pending]
  grind [pass, classify]

-- A rule that takes an unmatched row as no review ends the repair on an empty
-- answer, with a review classified wrongly. The production rule changes nothing.
def guess (lower reached : Nat) (found : List Found) (rows : List Row) : List Row :=
  rows.map fun r => let next := r.fill lower reached found
    if next.pending lower reached then { next with review := some false } else next

theorem guessedAfterEmpty :
    let rows : List Row := [⟨5, 0, 7, 50, none⟩]
    reviewed 9 (guess 5 9 [] rows) = true ∧ guess 5 9 [] rows = [⟨5, 0, 7, 50, some false⟩] ∧
    pass 9 rows (9, []) = rows ∧
    pass 9 rows (9, [⟨5, 0, 7, 50, true, true⟩]) = [⟨5, 0, 7, 50, some true⟩] := by decide

end Repairs
#print axioms Repairs.archiveComplete
#print axioms Repairs.progressKept
#print axioms Repairs.unexplainedKept
#print axioms Repairs.reviewedFromLogs
#print axioms Repairs.reviewKept
#print axioms Repairs.guessedAfterEmpty
