import Market
import Indexer

namespace SQL

-- SQL WHERE retains only true. Boolean disjunction and conjunction
-- on the retained sets are sound even with UNKNOWN inputs.
abbrev Truth := Option Bool
def keep (t : Truth) : Bool := t == some true
def and3 (a b : Truth) : Truth :=
  if a == some false || b == some false then some false
  else if a.isNone || b.isNone then none else some true
def or3 (a b : Truth) : Truth :=
  if keep a || keep b then some true
  else if a.isNone || b.isNone then none else some false

theorem whereAndOr (a b : Truth) :
    keep (and3 a b) = (keep a && keep b) ∧ keep (or3 a b) = (keep a || keep b) := by
  cases a <;> cases b <;> simp [keep, and3, or3] <;> grind

-- Within a touched contract, order by descending block and log index.
-- The input relation is in ascending canonical order. DISTINCT ON takes
-- the first row for the token, then NULLIF maps a burn to SQL NULL.
def distinctOwner (token : Nat) (rows : List (Market.Row Market.Transfer)) :=
  (rows.reverse.find? (fun r => r.value.token == token)).map fun r =>
    Market.Row.mk r.height (if r.value.recipient = 0 then none else some r.value.recipient)

theorem ownership (token : Nat) (rows : List (Market.Row Market.Transfer)) :
    distinctOwner token rows = Market.latest (Market.owner token) rows := by
  rw [← Market.lookup]
  unfold distinctOwner Market.descending
  generalize rows.reverse = rev
  induction rev with
  | nil => rfl
  | cons x xs ih =>
    by_cases h : x.value.token = token <;> simp [Market.owner, h] at ih ⊢
    exact ih

-- COUNT(*) counts even NULL prices. SUM ignores them, returning NULL
-- if none are present. Key includes day, currency, contract and item.
structure Item where
  key : Option Nat
  price : Option Nat

def add (p : Option Nat) (total : Option Nat) :=
  match p with
  | none => total
  | some n => some (n + total.getD 0)

def aggregate (rows : List Item) :=
  rows.foldr (fun r acc => (acc.1 + 1, add r.price acc.2)) (0, none)

theorem totals (rows : List Item) :
    aggregate rows = (rows.length, if (rows.filterMap Item.price).isEmpty then none
      else some (rows.filterMap Item.price).sum) := by
  induction rows with
  | nil => rfl
  | cons x xs ih =>
    unfold aggregate at *
    rw [List.foldr_cons, ih]
    cases h : x.price <;> cases h' : xs.filterMap Item.price <;>
      simp [h, h', add]

def group (key : Nat) (rows : List Item) :=
  rows.filter (fun r => r.key == some key)

theorem grouped (key : Nat) (rows : List Item) :
    let xs := group key rows
    let ps := xs.filterMap Item.price
    (if xs.isEmpty then none else some (aggregate xs)) =
      if xs.length = 0 then none else some (xs.length, if ps.isEmpty then none else some ps.sum) := by
  simp [totals, List.isEmpty_iff]

theorem nullItemExcluded (key : Nat) (r : Item) (rows : List Item) (missing : r.key = none) :
    group key (r :: rows) = group key rows := by simp [group, missing]

end SQL

-- The reduced integer rates used by the production walk preserve both
-- bounds for every gap and height delta on the configured networks.
theorem Walker.rates (gap blocks : Nat) :
    Walker.back gap 1000 = gap ∧ Walker.back gap 500 = gap * 2 ∧
    blocks * 30000 / 1000 = blocks * 30 ∧ blocks * 6000 / 1000 = blocks * 6 := by
  unfold Walker.back
  omega

#print axioms SQL.whereAndOr
#print axioms SQL.ownership
#print axioms SQL.grouped
#print axioms SQL.nullItemExcluded
#print axioms Walker.rates
