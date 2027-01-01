import Std

/-!
What one use of a signed credit costs, and what all the uses of a credit do.

* `monotone`: a smaller value has a price when a larger one does, never a higher one.
* `notNegative`: no use costs less than nothing, one found after a later use
  settled as the purchase included.
* `rounding`: a price covers the value's USD floored to a USD-wei, and when that
  floor is positive one credit fewer would not.
* `headroom`: a first use pays the smaller of its value and the signed one, less
  the purchase's share, at the price of any use of that value. Without a share
  it pays none.
* `dust`: only a use of no MANA is free. `dustFree` is one the cents would give away.
* `unpriced`: without a usable rate a use costs nothing above the charge.
* `billed`: a credit costs its charge, the headroom of its earliest use and the
  price of each other one.
* `anyOrder`: so the same uses cost the same in total, found in any order, when
  each has a price or none has. `unpricedOrder` is what is left otherwise.
* `shareKept`: a use keeps the purchase's share that the credit had when it was
  mined, whatever raises come later. `raisedShare` prices it with the last one.

Mirrors `remainder_credits`, `first_use_excess_credits`, `SignedCredit` and
`SHARE_AT_USE_SQL` of `credits/settlement.rs`, the raise in `take_live_pledge` of
`credits/authorize.rs`, and the conversions of `types.rs`.

Waiting for #6384: `SignedCredit` and its late use.
Waiting for #6414: the share of each use, and the price of the last cents of an `i64`.

Taken as given: a credit's other terms do not change, a raise and a block are
timed by clocks that agree, every use has the time of its block, and the bound
`Word` where a theorem names it.
-/
namespace Price

def total (f : α → Int) : List α → Int
  | [] => 0
  | x :: xs => f x + total f xs

-- `U256::from_str_radix` on the text of a `numeric(78,0)`.
def parse (n : Int) : Option Nat :=
  if 0 ≤ n ∧ n < 2^256 then some n.toNat else none

def i64Max : Nat := 2^63 - 1

-- `U256::div_ceil`.
def up (a b : Nat) := (a + (b - 1)) / b

-- `UsdCents::credits_ceil` of cents that are not negative: ten to a credit.
def credits (cents : Nat) := cents / 10 + if cents % 10 = 0 then 0 else 1

-- What a row of `credits.authorizations` prices all its uses with. `none` is NULL.
structure Terms where
  cents : Nat
  amount : Int
  rate : Option Int
  decimals : Option Int
  deriving DecidableEq

-- `ManaUsdRate::new` after the parses of `remainder_credits`.
def usdRate (t : Terms) : Option (Nat × Nat) :=
  match t.rate.bind parse, t.decimals with
  | some r, some d => if r ≠ 0 ∧ 0 ≤ d ∧ d ≤ 36 then some (r, d.toNat) else none
  | _, _ => none

-- `ManaWei::usd_cents_ceil`: the USD-wei floor, then the cents round up.
def usdCents (wei : Nat) (rate : Nat × Nat) : Option Nat :=
  if wei * rate.1 < 2^256 ∧ up (wei * rate.1 / 10^rate.2) (10^16) ≤ i64Max then
    some (up (wei * rate.1 / 10^rate.2) (10^16))
  else none

-- `remainder_credits`. A positive value costs at least one credit.
def rest (t : Terms) (value : Int) : Option Nat :=
  match usdRate t, parse value with
  | some r, some v => (usdCents v r).map fun cents => max (credits cents) (if v = 0 then 0 else 1)
  | _, _ => none

-- The MANA of one use, and the purchase's share of the credit when it was mined.
structure Spent where
  value : Int
  share : Option Int
  deriving DecidableEq

-- `first_use_excess_credits`: what a first use consumed above the purchase's
-- share, up to the signed value.
def excess (t : Terms) (s : Spent) : Option Nat :=
  match s.share with
  | none => some 0
  | some share =>
    match parse s.value, parse t.amount, parse share with
    | some v, some signed, some s =>
      if min v signed - s = 0 then some 0 else rest t ((min v signed - s : Nat) : Int)
    | _, _, _ => none

-- `SignedCredit::charge`.
def charge (t : Terms) : Nat := credits t.cents

-- `SignedCredit::remainder`: the use the purchase settled on is described by
-- whether it is later in the log, and what it spent when its log is still there.
def remainder (t : Terms) (s : Spent) : Bool × Option Spent → Option Int
  | (true, some later) =>
    match excess t s, rest t later.value, excess t later with
    | some own, some whole, some counted => some (own + whole - counted)
    | _, _, _ => none
  | _ => (rest t s.value).map Int.ofNat

theorem credits_mono {a b : Nat} (h : a ≤ b) : credits a ≤ credits b := by
  unfold credits
  split <;> split <;> omega

theorem usdCents_mono {a b : Nat} {r : Nat × Nat} {cents : Nat} (h : a ≤ b)
    (hb : usdCents b r = some cents) : ∃ less, usdCents a r = some less ∧ less ≤ cents := by
  have hm : a * r.1 ≤ b * r.1 := Nat.mul_le_mul_right _ h
  have hu : up (a * r.1 / 10^r.2) (10^16) ≤ up (b * r.1 / 10^r.2) (10^16) :=
    Nat.div_le_div_right (Nat.add_le_add_right (Nat.div_le_div_right hm) _)
  grind [usdCents]

theorem rest_some {t : Terms} {value : Int} {p : Nat} (h : rest t value = some p) :
    ∃ r v cents, usdRate t = some r ∧ parse value = some v ∧ usdCents v r = some cents ∧
      p = max (credits cents) (if v = 0 then 0 else 1) := by
  unfold rest at h
  split at h
  · rename_i r v hr hv
    obtain ⟨cents, hc, hp⟩ := Option.map_eq_some_iff.mp h
    exact ⟨r, v, cents, hr, hv, hc, hp.symm⟩
  · simp at h

theorem parse_nat {v : Nat} (h : v < 2^256) : parse (v : Int) = some v := by
  grind [parse]

theorem parse_some {n : Int} {v : Nat} (h : parse n = some v) : n = v ∧ v < 2^256 := by
  grind [parse]

theorem monotone {t : Terms} {a b : Nat} {p : Nat} (le : a ≤ b)
    (h : rest t (b : Int) = some p) : ∃ q, rest t (a : Int) = some q ∧ q ≤ p := by
  obtain ⟨r, v, cents, hr, hv, hc, rfl⟩ := rest_some h
  obtain ⟨eq, bound⟩ := parse_some hv
  obtain rfl : b = v := by omega
  obtain ⟨less, hl, hle⟩ := usdCents_mono le hc
  have mono := credits_mono hle
  refine ⟨_, by simp [rest, hr, parse_nat (Nat.lt_of_le_of_lt le bound), hl]; rfl, ?_⟩
  split <;> split <;> omega

-- The headroom counted in a use costs no more than the whole use.
theorem excess_le {t : Terms} {s : Spent} {e p : Nat}
    (he : excess t s = some e) (hp : rest t s.value = some p) : e ≤ p := by
  unfold excess at he
  split at he
  · simp at he; omega
  · split at he
    · rename_i v signed s hv _ _
      obtain ⟨eq, _⟩ := parse_some hv
      rw [eq] at hp
      obtain ⟨q, hq, le⟩ := monotone (by omega : min v signed - s ≤ v) hp
      grind
    · simp at he

theorem notNegative {t : Terms} {s : Spent} {first : Bool × Option Spent} {p : Int}
    (h : remainder t s first = some p) : 0 ≤ p := by
  unfold remainder at h
  split at h
  · split at h
    · rename_i hw hc
      have := excess_le hc hw
      grind
    · simp at h
  · obtain ⟨q, _, rfl⟩ := Option.map_eq_some_iff.mp h
    exact Int.natCast_nonneg q

-- What the 256 bits of a `U256` hold.
def Word (n : Int) : Prop := 0 ≤ n ∧ n < 2^256

theorem headroom (t : Terms) (value : Int) :
    excess t ⟨value, none⟩ = some 0 ∧
    ∀ share, Word value → Word t.amount → Word share →
      excess t ⟨value, some share⟩ = if min value t.amount ≤ share then some 0
        else rest t (min value t.amount - share) := by
  have word : ∀ n, Word n → parse n = some n.toNat ∧ (n.toNat : Int) = n := fun n h =>
    ⟨ite_eq_left h, Int.toNat_of_nonneg h.1⟩
  refine ⟨rfl, fun share hv ha hs => ?_⟩
  obtain ⟨pv, ev⟩ := word _ hv
  obtain ⟨pa, ea⟩ := word _ ha
  obtain ⟨ps, es⟩ := word _ hs
  simp only [excess, pv, pa, ps]
  split <;> split <;> first | omega | (congr 1; omega) | rfl

-- A credit is 10^17 USD-wei: one floor to a USD-wei, then both roundings up.
theorem rounding {t : Terms} {value : Int} {p : Nat} (h : rest t value = some p) :
    ∃ rate decimals v, usdRate t = some (rate, decimals) ∧ parse value = some v ∧
      v * rate / 10^decimals ≤ p * 10^17 ∧
      (0 < v * rate / 10^decimals → (p - 1) * 10^17 < v * rate / 10^decimals) := by
  obtain ⟨⟨rate, decimals⟩, v, cents, hr, hv, hc, rfl⟩ := rest_some h
  refine ⟨rate, decimals, v, hr, hv, ?_⟩
  unfold usdCents up at hc
  split at hc <;> simp at hc
  have zero : v = 0 → v * rate / 10^decimals = 0 := fun e => by simp [e]
  generalize v * rate / 10^decimals = usd at hc zero ⊢
  unfold credits
  grind

theorem dust {t : Terms} {value : Int} {p : Nat} (h : rest t value = some p) :
    p = 0 ↔ value = 0 := by
  obtain ⟨r, v, cents, _, hv, hc, rfl⟩ := rest_some h
  obtain ⟨rfl, _⟩ := parse_some hv
  by_cases zero : v = 0
  · subst zero
    simp [usdCents, up] at hc
    simp [← hc, credits]
  · simp [zero]

theorem unpriced {t : Terms} (unusable : usdRate t = none) (s : Spent) :
    rest t s.value = none ∧ (excess t s).getD 0 = 0 := by
  have h : ∀ v, rest t v = none := by simp [rest, unusable]
  grind [excess]

/-! ## One credit's uses, in whatever order the index finds them -/

-- A use's position numbers its (block, log index) in the chain's order.
structure Use where
  pos : Nat
  spent : Spent
  deriving DecidableEq

-- What a credit has cost so far and the use its purchase settled on.
abbrev Bill := Int × Option Use

-- One more use settled: a purchase when it is the credit's first, a remainder
-- after. What cannot be priced costs nothing.
def settleUse (t : Terms) : Bill → Use → Bill
  | (_, none), u => ((charge t : Int) + (excess t u.spent).getD 0, some u)
  | (sum, some f), u =>
    (sum + (remainder t u.spent (decide (u.pos < f.pos), some f.spent)).getD 0,
      if u.pos < f.pos then some u else some f)

def bill (t : Terms) (uses : List Use) : Bill := uses.foldl (settleUse t) (0, none)

def restOr0 (t : Terms) (value : Int) : Int := (rest t value).getD 0
def excessOr0 (t : Terms) (s : Spent) : Int := (excess t s).getD 0

-- Every use of the credit has a price, or none has because the credit's rate
-- is missing or refused.
def Priced (t : Terms) (uses : List Use) : Prop :=
  (∀ u ∈ uses, (rest t u.spent.value).isSome ∧ (excess t u.spent).isSome) ∨ usdRate t = none

theorem remainder_rest (t : Terms) (s : Spent) (first : Option Spent) :
    (remainder t s (false, first)).getD 0 = restOr0 t s.value := by
  cases h : rest t s.value <;> simp [remainder, restOr0, h]

theorem remainder_late {t : Terms} {uses : List Use} (ok : Priced t uses) {a b : Use}
    (ha : a ∈ uses) (hb : b ∈ uses) : (remainder t a.spent (true, some b.spent)).getD 0 =
      excessOr0 t a.spent + restOr0 t b.spent.value - excessOr0 t b.spent := by
  have : ((rest t b.spent.value).isSome ∧ (excess t b.spent).isSome ∧ (excess t a.spent).isSome) ∨
      (rest t b.spent.value = none ∧ (excess t b.spent).getD 0 = 0 ∧ (excess t a.spent).getD 0 = 0) :=
    ok.imp (fun h => ⟨(h b hb).1, (h b hb).2, (h a ha).2⟩) fun h =>
      ⟨(unpriced h _).1, (unpriced h _).2, (unpriced h _).2⟩
  cases h1 : rest t b.spent.value <;> cases h2 : excess t b.spent <;> cases h3 : excess t a.spent <;>
    simp_all [remainder, restOr0, excessOr0]

theorem billed (t : Terms) (uses : List Use) (ok : Priced t uses) (any : uses ≠ []) :
    ∃ f ∈ uses, (∀ u ∈ uses, f.pos ≤ u.pos) ∧ bill t uses =
      ((charge t : Int) + excessOr0 t f.spent + total (fun u => restOr0 t u.spent.value) uses -
        restOr0 t f.spent.value, some f) := by
  -- From a use already settled, over the others.
  have go : ∀ (later : List Use) (sum : Int) (f : Use), f ∈ uses → (∀ u ∈ later, u ∈ uses) →
      ∃ g, (g = f ∨ g ∈ later) ∧ g.pos ≤ f.pos ∧ (∀ u ∈ later, g.pos ≤ u.pos) ∧
        later.foldl (settleUse t) (sum + excessOr0 t f.spent - restOr0 t f.spent.value, some f) =
          (sum + excessOr0 t g.spent + total (fun u => restOr0 t u.spent.value) later -
            restOr0 t g.spent.value, some g) := by
    intro later
    induction later with
    | nil => intro sum f _ _; exact ⟨f, by simp [total]⟩
    | cons u later ih =>
      intro sum f hf sub
      have hu := sub u (by simp)
      have late := remainder_late ok hu hf
      have := remainder_rest t u.spent (some f.spent)
      by_cases early : u.pos < f.pos
      · obtain ⟨g, h1, h2, h3, h4⟩ := ih (sum + restOr0 t u.spent.value) u hu (by simp_all)
        refine ⟨g, by grind, by omega, by grind, ?_⟩
        rw [List.foldl_cons, settleUse]
        simp only [early, decide_true, ite_true, late, total]
        grind
      · obtain ⟨g, h1, h2, h3, h4⟩ := ih (sum + restOr0 t u.spent.value) f hf (by simp_all)
        refine ⟨g, by grind, h2, by grind, ?_⟩
        rw [List.foldl_cons, settleUse]
        simp only [early, decide_false, ite_false, this, total]
        grind
  obtain ⟨u, later, eq⟩ := List.exists_cons_of_ne_nil any
  obtain ⟨g, h1, h2, h3, h4⟩ := go later (charge t + restOr0 t u.spent.value) u (by simp [eq])
    (by simp_all)
  refine ⟨g, by grind, by grind, ?_⟩
  simp only [eq, bill, List.foldl_cons, settleUse, total]
  rw [show (charge t : Int) + ((excess t u.spent).getD 0 : Nat) = charge t + restOr0 t u.spent.value +
    excessOr0 t u.spent - restOr0 t u.spent.value by unfold excessOr0; omega, h4]
  grind

theorem anyOrder (t : Terms) (a b : List Use) (same : a.Perm b) (ok : Priced t a)
    (distinct : ∀ u ∈ a, ∀ v ∈ a, u.pos = v.pos → u = v) : bill t a = bill t b := by
  have sums : ∀ f : Use → Int, total f a = total f b := by
    intro f
    clear ok distinct
    induction same <;> grind [total]
  by_cases empty : a = []
  · simp_all
  · obtain ⟨f, hf, least, ea⟩ := billed t a ok empty
    obtain ⟨g, hg, least', eb⟩ := billed t b (by grind [Priced]) (by grind)
    obtain rfl : f = g := distinct f hf g (same.mem_iff.mpr hg)
      (Nat.le_antisymm (least g (same.mem_iff.mpr hg)) (least' f (same.mem_iff.mp hf)))
    rw [ea, eb, sums]

def mana (tenths : Nat) : Int := tenths * 10^17

-- 6.00 USD at 0.30 USD/MANA: 20.4 MANA is the purchase's, 30.6 are signed.
def sixDollars : Terms :=
  { cents := 600, amount := mana 306, rate := some (3 * 10^17), decimals := some 18 }
def spent (value : Int) : Spent := ⟨value, some (mana 204)⟩

-- `Priced` is needed: a use past what 256 bits can price costs nothing as a
-- remainder, yet takes the other's headroom with it when it settled first.
theorem unpricedOrder :
    let (a, b) : Use × Use := (⟨1, spent (mana 300)⟩, ⟨2, spent (2^255)⟩)
    rest sixDollars b.spent.value = none ∧ (bill sixDollars [a, b]).1 = 89 ∧
      (bill sixDollars [b, a]).1 = 91 := by decide

-- The cents alone would give the smallest use away.
theorem dustFree : usdCents 1 (3 * 10^17, 18) = some 0 ∧ rest sixDollars 1 = some 1 := by decide

/-! ## The share of a use, when a retry of the purchase raises it -/

-- `purchase_wei`, and `superseded_purchase_shares` in the order of the raises.
structure Share where
  current : Option Int
  superseded : List (Int × Nat) := []
  deriving DecidableEq

-- `take_live_pledge` at a time: never above the signed value, never down.
def raise (amount : Int) (s : Share) : Int × Nat → Share
  | (asked, time) => match s.current with
    | none => s
    | some share =>
      if share < min amount asked then ⟨some (min amount asked), s.superseded ++ [(share, time)]⟩ else s

-- `SHARE_AT_USE_SQL`: the share that the first raise after the block replaced.
def Share.at (s : Share) (mined : Nat) : Option Int :=
  match s.superseded.find? (fun old => decide (mined < old.2)) with
  | some old => some old.1
  | none => s.current

theorem shareKept (amount : Int) (first : Option Int) (raises : List (Int × Nat))
    (ordered : raises.Pairwise (·.2 ≤ ·.2)) (mined : Nat) :
    (raises.foldl (raise amount) ⟨first, []⟩).at mined =
      ((raises.filter fun r => decide (r.2 ≤ mined)).foldl (raise amount) ⟨first, []⟩).current := by
  have early : ∀ (rs : List (Int × Nat)) (s : Share), (∀ r ∈ rs, r.2 ≤ mined) →
      (∀ o ∈ s.superseded, o.2 ≤ mined) →
      ∀ o ∈ (rs.foldl (raise amount) s).superseded, o.2 ≤ mined := by
    intro rs
    induction rs with
    | nil => intro s _ h; exact h
    | cons r rs ih =>
      intro s hr hs
      refine ih _ (fun x hx => hr x (by simp [hx])) ?_
      have := hr r (by simp)
      unfold raise
      grind
  have late : ∀ (rs : List (Int × Nat)) (s : Share), (∀ r ∈ rs, mined < r.2) →
      (rs.foldl (raise amount) s).at mined = s.at mined := by
    intro rs
    induction rs with
    | nil => intro s _; rfl
    | cons r rs ih =>
      intro s hr
      rw [List.foldl_cons, ih _ (fun x hx => hr x (by simp [hx]))]
      obtain ⟨asked, time⟩ := r
      have := hr (asked, time) (by simp)
      simp only [raise]
      split
      · rfl
      · rename_i share now
        split
        · simp only [Share.at, List.find?_append]
          cases s.superseded.find? (fun old => decide (mined < old.2)) <;> simp [this, now]
        · rfl
  have split : ∃ rest, raises = (raises.filter fun r => decide (r.2 ≤ mined)) ++ rest ∧
      ∀ r ∈ rest, mined < r.2 := by
    induction raises with
    | nil => exact ⟨[], rfl, by simp⟩
    | cons r rs ih =>
      obtain ⟨head, tail⟩ := List.pairwise_cons.mp ordered
      by_cases h : r.2 ≤ mined
      · obtain ⟨rest, eq, all⟩ := ih tail
        exact ⟨rest, by simpa [h] using eq, all⟩
      · refine ⟨r :: rs, ?_, by grind⟩
        rw [List.filter_eq_nil_iff.mpr (by grind)]; rfl
  obtain ⟨rest, eq, after⟩ := split
  conv => lhs; rw [eq]
  rw [List.foldl_append, late rest _ after]
  have none_ := early (raises.filter fun r => decide (r.2 ≤ mined)) ⟨first, []⟩ (by simp) (by simp)
  unfold Share.at
  rw [List.find?_eq_none.mpr (by simpa using none_)]

-- A use of the whole signed value in block 5, and a raise to that value at 7.
-- Priced with the last share, its 31 credits of headroom would be lost.
theorem raisedShare :
    let share := raise sixDollars.amount ⟨some (mana 204), []⟩ (mana 306, 7)
    excess sixDollars ⟨mana 306, share.at 5⟩ = some 31 ∧
      excess sixDollars ⟨mana 306, share.current⟩ = some 0 := by decide

end Price
#print axioms Price.monotone
#print axioms Price.notNegative
#print axioms Price.rounding
#print axioms Price.headroom
#print axioms Price.dust
#print axioms Price.unpriced
#print axioms Price.billed
#print axioms Price.anyOrder
#print axioms Price.unpricedOrder
#print axioms Price.dustFree
#print axioms Price.shareKept
#print axioms Price.raisedShare
