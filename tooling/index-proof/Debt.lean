import Price

/-!
What a wallet owes for credits used on chain, and how each settlement debits
it. One wallet, one chain and the manager its index folds.

* `conserved`: an attempt to settle keeps `balance - held - owed`, in cents,
  whatever it finds; `history` says so of any number of them.
* `settledExactly`: once nothing is left to settle, nothing is owed, and
  `balance - held` is what `balance - held - owed` was at the start.
* `debits`: so the debits are what was owed and the holds they ended.
* `chargeRefused`, `remainderRefused`, `headroomRefused`: a debit of more than
  nothing is refused, and changes nothing, exactly when the balance does not
  cover it beside the other credits' holds, or by itself for the charge of a
  purchase still held. A use that costs nothing is always settled.
  `deferred`: a use behind an unsettled one changes nothing.
* `chargeOnly`: a first use whose headroom alone is refused still pays its
  charge. Its row keeps the headroom as `unpaid`, and nothing else changes.
* `holdsCovered`: any debit but those of a held purchase's use leaves a balance
  that covers what the wallet still holds.
* `pays`: while `balance - held - owed` is not negative, the next use of every
  credit is debited in full, and so is the headroom it still owes.
* `sameHold`: a purchase counts as held by the statuses that hold a pledge.
* `countedTwice`, `lentTwice`: what goes wrong when every unread use is priced
  by the settled one, and when a pledge ignores what is owed.

Mirrors `owed_sql`, `owed_cents`, `settle_usage` and `settle_headroom` of
`credits/settlement.rs`, `settle_in_tx` of `credits/wallet.rs`, and `Spendable`,
`LIVE_STATUSES` and the reservation of `credits/authorize.rs`.

Taken as given: every read of a wallet sees one state (its row lock or one
snapshot), a credit's terms do not change once a use of it is read, a
transaction or savepoint that rolls back leaves no row, sums of cents fit an
`i64`, and what `Sound` says of each credit. The balance is
`floor(available * 10)`: debits are whole credits, so what is below a cent
never moves.
-/
namespace Debt
open Price

inductive Status | authorized | retired | released | expired | consumed
  deriving DecidableEq

-- `status IN ('authorized', 'retired')`: `LIVE_STATUSES` in `owed_sql`, and
-- spelled out in `Spendable`, the reservation and `settle_in_tx`.
def live : Status → Bool
  | .authorized | .retired => true
  | _ => false

-- `newly_consumed && !recovered` of `settle_usage`.
def pledged (s : Status) : Bool :=
  s != .consumed && !(s == .released || s == .expired)

theorem sameHold (s : Status) : pledged s = live s := by cases s <;> rfl

-- The idempotency keys of a credit's debits: `credit-used:<salt>`, that key
-- with `:headroom`, and `credit-used:<salt>:<block>:<log>`.
inductive Key | purchase | headroom | use (pos : Nat)
  deriving DecidableEq

structure Credit where
  terms : Terms
  status : Status
  -- Its settlement rows, the last one settled first: the position, and the
  -- MANA of the log if it is there.
  rows : List (Nat × Option Int)
  -- `unpaid_credits` of the purchase's row, 0 for NULL. No other row has any.
  unpaid : Nat
  keys : List Key
  -- The uses not settled, in log order.
  pending : List Use
  deriving DecidableEq

structure Wallet where
  balance : Int
  credits : List Credit
  deriving DecidableEq

def hold (c : Credit) : Int := if live c.status then c.terms.cents else 0
def held (w : Wallet) : Int := total hold w.credits

-- `ORDER BY s.block_number, s.log_index LIMIT 1`.
def first : List (Nat × Option Int) → Option (Nat × Option Int)
  | [] => none
  | r :: rs => match first rs with
    | none => some r
    | some f => if f.1 < r.1 then some f else some r

-- `settle_in_tx`: whole credits against cents. A negative amount is refused,
-- zero moves nothing and claims no key. A claimed key answers its first debit
-- again, here without the check that its address and amount are the same
-- (refused otherwise): `Sound` leaves none claimed. A hold's own purchase is
-- measured against the balance alone.
def debit (balance held amount : Int) (claimed wasHeld : Bool) : Option Int :=
  if amount < 0 then none
  else if amount = 0 ∨ claimed then some balance
  else if (if wasHeld then 0 else held) + 10 * amount ≤ balance then
    some (balance - 10 * amount)
  else none

-- `settle_usage` once the credit is read, with `others` the holds left when
-- its own status has become `consumed`. `none` is a refused or deferred one.
def settleCredit (balance others : Int) (c : Credit) (pos : Nat) : Option (Int × Credit) :=
  match c.pending.find? (fun u => u.pos == pos) with
  | none => none
  | some u =>
    if c.pending.any (fun e => decide (e.pos < u.pos)) then none
    else
      let done := { c with status := .consumed, rows := (u.pos, some u.value) :: c.rows,
                           pending := c.pending.filter (fun e => e.pos != u.pos) }
      match first c.rows with
      | some f =>
        let amount := (remainder c.terms u.value (decide (u.pos < f.1), f.2)).getD 0
        (debit balance others amount (c.keys.contains (.use u.pos)) false).map fun left =>
          (left, { done with keys := .use u.pos :: c.keys })
      | none =>
        let over := (excess c.terms u.value).getD 0
        (debit balance others (charge c.terms) (c.keys.contains .purchase)
            (pledged c.status)).map fun left =>
          -- The savepoint: refused, only the headroom's own debit is undone.
          if over = 0 then (left, { done with keys := .purchase :: c.keys })
          else match debit left others over (c.keys.contains .headroom) false with
            | some less => (less, { done with keys := .headroom :: .purchase :: c.keys })
            | none => (left, { done with keys := .purchase :: c.keys, unpaid := over })

-- The unpaid headroom `owed_sql` and `UNPAID_HEADROOM_SQL` read: both join the
-- log of its row, the first one settled.
def owing (c : Credit) : Nat :=
  match c.rows.getLast? with
  | some (_, some _) => c.unpaid
  | _ => 0

-- `settle_headroom`, of a row the pass selects.
def retryCredit (balance held : Int) (c : Credit) : Option (Int × Credit) :=
  if owing c = 0 then none
  else (debit balance held (owing c) (c.keys.contains .headroom) false).map fun left =>
    (left, { c with unpaid := 0, keys := .headroom :: c.keys })

inductive Attempt
  | use (credit pos : Nat)
  | headroom (credit : Nat)

-- One transaction of a pass. Without a new state it rolled back.
def settle? (w : Wallet) : Attempt → Option Wallet
  | .use i pos => w.credits[i]?.bind fun c =>
      (settleCredit w.balance
        (held { w with credits := w.credits.set i { c with status := .consumed } }) c pos).map
        fun (balance, c) => ⟨balance, w.credits.set i c⟩
  | .headroom i => w.credits[i]?.bind fun c =>
      (retryCredit w.balance (held w) c).map
        fun (balance, c) => ⟨balance, w.credits.set i c⟩

def settle (w : Wallet) (a : Attempt) : Wallet := (settle? w a).getD w
def run (w : Wallet) (as : List Attempt) : Wallet := as.foldl settle w

/-! ## What the wallet owes -/

-- The next use of a credit: its purchase with the headroom it consumed, or a
-- remainder by the settlement recorded first.
def next (c : Credit) (u : Use) : Int :=
  match first c.rows with
  | none => (charge c.terms : Int) + ((excess c.terms u.value).getD 0 : Nat)
  | some f => (remainder c.terms u.value (decide (u.pos < f.1), f.2)).getD 0

def behind (t : Terms) (later : List Use) : Int :=
  total (fun v => (remainder t v.value (false, none)).getD 0) later

-- The credits of one credit's uses not settled, as `owed_cents` prices them:
-- those behind the next one as remainders.
def dues (c : Credit) : Int :=
  match c.pending with
  | [] => 0
  | u :: later => next c u + behind c.terms later

-- The hold a live pledge's first use is paid from.
def covered (c : Credit) : Int :=
  if c.pending ≠ [] ∧ first c.rows = none ∧ live c.status then c.terms.cents else 0

-- `owed_cents`.
def owed (w : Wallet) : Int :=
  max 0 (10 * (total (fun c => (owing c : Int)) w.credits + total dues w.credits) -
    total covered w.credits)

def net (w : Wallet) : Int := w.balance - held w - owed w

-- What the database keeps true of a credit, each kept by `settle` as well: the
-- CHECK on its cents, one row per position, a use not settled is one without a
-- row, and a settlement writes its row, the status and its keys in one
-- transaction. `fits` is about the values alone.
structure Sound (c : Credit) : Prop where
  cents : 0 < c.terms.cents
  order : c.pending.Pairwise (fun a b => a.pos < b.pos)
  consumed : c.rows ≠ [] → c.status = .consumed
  fresh : c.rows = [] → c.keys = [] ∧ c.unpaid = 0
  headroom : .headroom ∈ c.keys → c.unpaid = 0
  use : ∀ p, .use p ∈ c.keys → ∃ r ∈ c.rows, r.1 = p
  apart : ∀ u ∈ c.pending, ∀ r ∈ c.rows, r.1 ≠ u.pos
  fitsPending : ∀ u ∈ c.pending, Fits c.terms u.value
  fitsRows : ∀ r ∈ c.rows, ∀ v, r.2 = some v → Fits c.terms v

def Good (w : Wallet) : Prop := ∀ c ∈ w.credits, Sound c

-- What one credit takes from the balance: its hold, and its debts beyond it.
def load (c : Credit) : Int := hold c + 10 * ((owing c : Int) + dues c) - covered c

theorem total_set (f : α → Int) (l : List α) (i : Nat) (c d : α) (h : l[i]? = some c) :
    total f (l.set i d) = total f l - f c + f d := by
  induction l generalizing i <;> cases i <;> grind [total]

theorem total_le (f g : α → Int) (l : List α) (h : ∀ x ∈ l, f x ≤ g x) :
    total f l ≤ total g l := by
  induction l <;> grind [total]

theorem total_nonneg (f : α → Int) (l : List α) (h : ∀ x ∈ l, 0 ≤ f x) : 0 ≤ total f l := by
  induction l <;> grind [total]

-- Without one of them.
theorem total_rest {f g : α → Int} {l : List α} (h : ∀ x ∈ l, 0 ≤ f x ∧ f x ≤ g x) {i : Nat}
    {c : α} (hc : l[i]? = some c) :
    0 ≤ total f l - f c ∧ total f l - f c ≤ total g l - g c := by
  induction l generalizing i with
  | nil => simp at hc
  | cons x l ih =>
    have := total_nonneg f l fun y hy => (h y (by simp [hy])).1
    have := total_le f g l fun y hy => (h y (by simp [hy])).2
    cases i <;> simp_all [total] <;> grind

theorem first_none {rows : List (Nat × Option Int)} : first rows = none ↔ rows = [] := by
  cases rows <;> grind [first]

theorem first_mem {rows : List (Nat × Option Int)} {f} (h : first rows = some f) : f ∈ rows := by
  induction rows generalizing f <;> grind [first]

theorem first_cons (r : Nat × Option Int) (rs) :
    ∃ f, first (r :: rs) = some f ∧ f.1 ≤ r.1 := by
  grind [first]

theorem next_nonneg {c : Credit} (ok : Sound c) (u : Use) : 0 ≤ next c u := by
  unfold next
  split
  · exact Int.add_nonneg (Int.natCast_nonneg _) (Int.natCast_nonneg _)
  · rename_i f hf
    cases hr : remainder c.terms u.value (decide (u.pos < f.1), f.2) with
    | none => simp
    | some p =>
      exact notNegative (fun later h => ok.fitsRows f (first_mem hf) later (by simp_all)) hr

theorem behind_nonneg (t : Terms) (later : List Use) : 0 ≤ behind t later :=
  total_nonneg _ _ (fun v _ => by rw [remainder_rest]; exact Int.natCast_nonneg _)

theorem load_hold {c : Credit} (ok : Sound c) :
    0 ≤ hold c ∧ hold c + 10 * (owing c : Int) ≤ load c := by
  refine ⟨by unfold hold; split <;> omega, ?_⟩
  unfold load dues covered
  cases hp : c.pending with
  | nil => simp
  | cons u later =>
    have h1 := next_nonneg ok u
    have h2 := behind_nonneg c.terms later
    dsimp only
    split
    · rename_i h
      have : (c.terms.cents : Int) ≤ 10 * (charge c.terms : Int) := by
        unfold charge credits
        split <;> omega
      simp only [next, h.2.1] at h1 ⊢
      omega
    · omega

theorem net_load {w : Wallet} (ok : Good w) : net w = w.balance - total load w.credits := by
  have sums : ∀ l, total load l = total hold l +
      10 * (total (fun c => (owing c : Int)) l + total dues l) - total covered l := by
    intro l
    induction l <;> grind [total, load]
  have := total_le hold load w.credits (fun c hc => by
    have := load_hold (ok c hc)
    omega)
  rw [sums] at this
  unfold net owed held
  rw [sums]
  omega

/-! ## One attempt, by the credit it is for -/

variable {w v : Wallet} {i : Nat} {c : Credit} {u : Use} {later : List Use}

theorem debit_some {balance held amount left : Int} {wasHeld : Bool}
    (h : debit balance held amount false wasHeld = some left) :
    left = balance - 10 * amount ∧ (wasHeld = false → left = balance ∨ held ≤ left) := by
  grind [debit]

theorem debit_none {balance held amount : Int} {wasHeld : Bool} (h : 0 ≤ amount) :
    debit balance held amount false wasHeld = none ↔
      amount ≠ 0 ∧ balance < (if wasHeld then 0 else held) + 10 * amount := by
  grind [debit]

-- The holds of the wallet's other credits.
def others (w : Wallet) (c : Credit) : Int := held w - hold c

theorem held_set (hc : w.credits[i]? = some c) (d : Credit) (left : Int) :
    held ⟨left, w.credits.set i d⟩ = others w c + hold d := by
  simp only [held, others, total_set hold _ _ _ _ hc]

theorem others_eq (hc : w.credits[i]? = some c) :
    held { w with credits := w.credits.set i { c with status := .consumed } } = others w c := by
  simp [held_set hc, hold, live]

-- What settling `u` makes of its credit.
def used (c : Credit) (u : Use) (later : List Use) (keys : List Key) (unpaid : Nat) : Credit :=
  ⟨c.terms, .consumed, (u.pos, some u.value) :: c.rows, unpaid, keys, later⟩

theorem next_find (ok : Sound c) (hp : c.pending = u :: later) :
    c.pending.find? (fun e => e.pos == u.pos) = some u ∧
      c.pending.any (fun e => decide (e.pos < u.pos)) = false ∧
      c.pending.filter (fun e => e.pos != u.pos) = later := by
  have lt := (List.pairwise_cons.mp (hp ▸ ok.order)).1
  rw [hp, List.filter_cons_of_neg (by simp), List.filter_eq_self]
  exact ⟨by simp, by simp; grind, by grind⟩

-- Only the next use of a credit is settled.
theorem opened {i pos : Nat} (ok : Good w) (h : settle? w (.use i pos) = some v) :
    ∃ c u later, w.credits[i]? = some c ∧ c.pending = u :: later ∧ pos = u.pos := by
  obtain ⟨c, hc, h⟩ := Option.bind_eq_some_iff.mp h
  have order := (ok c (List.mem_of_getElem? hc)).order
  cases find : c.pending.find? (fun u => u.pos == pos) with
  | none => simp [settleCredit, find] at h
  | some u =>
    cases early : c.pending.any (fun e => decide (e.pos < u.pos)) with
    | true => simp only [settleCredit, find, early, ite_true, Option.map_none, reduceCtorEq] at h
    | false =>
      have hu := List.mem_of_find?_eq_some find
      have at' : u.pos = pos := by simpa using List.find?_some find
      obtain ⟨x, later, hp⟩ := List.exists_cons_of_ne_nil (List.ne_nil_of_mem hu)
      have := List.any_eq_false.mp early x (by simp [hp])
      rw [hp, List.pairwise_cons] at order
      rw [hp, List.mem_cons] at hu
      exact ⟨c, x, later, hc, hp, by grind⟩

theorem useLater (ok : Good w) (hc : w.credits[i]? = some c) (hp : c.pending = u :: later)
    (rows : c.rows ≠ []) :
    settle? w (.use i u.pos) = (debit w.balance (others w c) (next c u) false false).map
      fun left => ⟨left, w.credits.set i (used c u later (.use u.pos :: c.keys) c.unpaid)⟩ := by
  have sound := ok c (List.mem_of_getElem? hc)
  obtain ⟨find, earliest, rest⟩ := next_find sound hp
  have fresh : Key.use u.pos ∉ c.keys := fun k => by
    obtain ⟨r, hr, e⟩ := sound.use _ k
    exact sound.apart u (by simp [hp]) r hr e
  cases hf : first c.rows with
  | none => exact absurd (first_none.mp hf) rows
  | some f =>
    simp only [settle?, hc, Option.bind_some, others_eq hc, settleCredit, find, earliest, rest, hf]
    simp [next, hf, fresh, used, Function.comp_def]

theorem useFirst (ok : Good w) (hc : w.credits[i]? = some c) (hp : c.pending = u :: later)
    (rows : c.rows = []) : settle? w (.use i u.pos) =
      (debit w.balance (others w c) (charge c.terms) false (live c.status)).map fun left =>
        let over := (excess c.terms u.value).getD 0
        if over = 0 then ⟨left, w.credits.set i (used c u later [.purchase] 0)⟩
        else match debit left (others w c) over false false with
          | some less => ⟨less, w.credits.set i (used c u later [.headroom, .purchase] 0)⟩
          | none => ⟨left, w.credits.set i (used c u later [.purchase] over)⟩ := by
  have sound := ok c (List.mem_of_getElem? hc)
  obtain ⟨find, earliest, rest⟩ := next_find sound hp
  obtain ⟨keys, unpaid⟩ := sound.fresh rows
  simp only [settle?, hc, Option.bind_some, others_eq hc, settleCredit, find, earliest, rest,
    first_none.mpr rows]
  simp only [keys, unpaid, sameHold, Bool.false_eq_true, ite_false, List.contains_nil,
    Option.map_map, used]
  congr 1
  funext left
  simp only [Function.comp_def]
  split
  · rfl
  · split <;> simp_all

theorem retried (ok : Good w) (hc : w.credits[i]? = some c) (owes : owing c ≠ 0) :
    settle? w (.headroom i) = (debit w.balance (held w) (owing c) false false).map fun left =>
      ⟨left, w.credits.set i { c with unpaid := 0, keys := .headroom :: c.keys }⟩ := by
  have fresh : Key.headroom ∉ c.keys := fun k => by
    have := (ok c (List.mem_of_getElem? hc)).headroom k
    unfold owing at owes
    split at owes <;> omega
  simp [settle?, hc, retryCredit, owes, fresh, Function.comp_def]

/-! ## Each settlement, and every history of them -/

-- Before its next use is settled, a credit's hold is what pays for it.
theorem load_next (ok : Sound c) (hp : c.pending = u :: later) :
    load c = 10 * ((owing c : Int) + next c u + behind c.terms later) := by
  have := ok.consumed
  have := @first_none c.rows
  grind [load, dues, covered, hold, live]

-- After it, the first settlement is at or before that use, and has no hold.
theorem load_used (ok : Sound c) (hp : c.pending = u :: later) (keys : List Key) (unpaid : Nat) :
    let d := used c u later keys unpaid
    load d = 10 * ((owing d : Int) + behind c.terms later) := by
  intro d
  have order := ok.order
  rw [hp] at order
  obtain ⟨f, hf, le⟩ := first_cons (u.pos, some u.value) c.rows
  have : dues d = behind c.terms later := by
    unfold dues
    cases later with
    | nil => rfl
    | cons v later =>
      have := (List.pairwise_cons.mp order).1 v (by simp)
      simp only [d, used, next, hf, behind, total, remainder_rest,
        decide_eq_false (show ¬ v.pos < f.1 by omega)]
  simp only [load, this]
  simp [hold, live, covered, d, used]

-- What a granted attempt makes of its credit and of the wallet: what leaves the
-- balance is what the credit no longer takes from it.
def Step (w v : Wallet) (a : Attempt) : Prop :=
  ∃ i c d, w.credits[i]? = some c ∧ v.credits = w.credits.set i d ∧
    v.balance - load d = w.balance - load c ∧ Sound d ∧ d ≠ c ∧
    ((∀ pos, a = .use i pos → live c.status = false) →
      v.balance = w.balance ∨ held v ≤ v.balance)

theorem useStep (good : Good w) (hc : w.credits[i]? = some c) (hp : c.pending = u :: later)
    {keys unpaid left} (e : ⟨left, w.credits.set i (used c u later keys unpaid)⟩ = v)
    (known : ∀ k ∈ keys, k = .use u.pos ∨ k = .purchase ∨ k = .headroom ∨ k ∈ c.keys)
    (zero : .headroom ∈ keys → unpaid = 0)
    (paid : left = w.balance - 10 * ((owing c : Int) + next c u - owing (used c u later keys unpaid)))
    (free : live c.status = false → left = w.balance ∨ others w c ≤ left) :
    Step w v (.use i u.pos) := by
  subst e
  have ok := good c (List.mem_of_getElem? hc)
  refine ⟨i, c, _, hc, rfl, by simp only [load_next ok hp, load_used ok hp]; omega, ?_,
    fun e => ?_, fun h => by
      rw [held_set hc]; simpa [hold, live, used] using free (h _ rfl)⟩
  · obtain ⟨h1, h2, _, _, _, h7, h8, h9, h10⟩ := ok
    rw [hp] at h2 h8 h9
    obtain ⟨lt, h2⟩ := List.pairwise_cons.mp h2
    refine ⟨h1, h2, fun _ => rfl, by simp [used], zero, ?_, ?_,
      fun v hv => h9 v (by simp_all [used]), ?_⟩ <;> simp only [used]
    · intro p k
      have := h7 p
      rcases known _ k with e | e | e | k <;> simp_all
    · grind
    · grind
  · have := congrArg (fun c => c.pending.length) e
    simp [used, hp] at this

theorem granted (ok : Good w) {a : Attempt} (h : settle? w a = some v) : Step w v a := by
  cases a with
  | use i pos =>
    obtain ⟨c, u, later, hc, hp, rfl⟩ := opened ok h
    have sound := ok c (List.mem_of_getElem? hc)
    by_cases rows : c.rows = []
    · have price : next c u = (charge c.terms : Int) + ((excess c.terms u.value).getD 0 : Nat) := by
        simp [next, first_none.mpr rows]
      have none' : owing c = 0 ∧ ∀ keys unpaid, owing (used c u later keys unpaid) = unpaid := by
        simp [owing, used, rows]
      rw [useFirst ok hc hp rows] at h
      obtain ⟨left, hd, h⟩ := Option.map_eq_some_iff.mp h
      have one := debit_some hd
      simp only at h
      split at h
      · exact useStep ok hc hp h (by simp) (by simp) (by rw [none'.2]; omega) one.2
      · split at h
        · have two := debit_some ‹_›
          exact useStep ok hc hp h (by simp) (by simp) (by rw [none'.2]; omega) (by grind)
        · exact useStep ok hc hp h (by simp) (by simp) (by rw [none'.2]; omega) one.2
    · have same : owing (used c u later (.use u.pos :: c.keys) c.unpaid) = owing c := by
        simp [owing, used, List.getLast?_cons, List.getLast?_eq_some_getLast rows]
      rw [useLater ok hc hp rows] at h
      obtain ⟨left, hd, h⟩ := Option.map_eq_some_iff.mp h
      have one := debit_some hd
      have := sound.headroom
      exact useStep ok hc hp h (by simp; grind) (by simp_all) (by omega) (fun _ => one.2 rfl)
  | headroom i =>
    obtain ⟨c, hc, e⟩ := Option.bind_eq_some_iff.mp h
    have owes : owing c ≠ 0 := fun zero => by simp [retryCredit, zero] at e
    have sound := ok c (List.mem_of_getElem? hc)
    have rows : c.rows ≠ [] := fun e => owes (by simp [owing, e])
    have zero : ∀ keys, owing { c with unpaid := 0, keys } = 0 := by
      intro keys; unfold owing; split <;> rfl
    have same : dues { c with unpaid := 0, keys := .headroom :: c.keys } = dues c := rfl
    rw [retried ok hc owes] at h
    obtain ⟨left, hd, rfl⟩ := Option.map_eq_some_iff.mp h
    have one := debit_some hd
    refine ⟨i, c, _, hc, rfl, ?_, ⟨sound.cents, sound.order, sound.consumed,
      fun e => absurd e rows, fun _ => rfl, by simpa using sound.use, sound.apart,
      sound.fitsPending, sound.fitsRows⟩, fun e => owes (e ▸ zero _), fun _ => ?_⟩
    · simp only [load, same, zero, hold, covered]
      omega
    · rw [held_set hc]
      simpa [others, hold] using one.2 rfl

theorem conserved (ok : Good w) (a : Attempt) : net (settle w a) = net w ∧ Good (settle w a) := by
  cases h : settle? w a with
  | none => simp [settle, h, ok]
  | some v =>
    obtain ⟨i, c, d, hc, hv, eq, hd, _⟩ := granted ok h
    have good : Good v := fun x hx =>
      (List.mem_or_eq_of_mem_set (hv ▸ hx)).elim (ok x) (fun e => e ▸ hd)
    rw [show settle w a = v by simp [settle, h], net_load good, net_load ok, hv,
      total_set load _ _ _ _ hc]
    exact ⟨by omega, good⟩

-- A debit without a hold of its own leaves what the wallet still holds.
theorem holdsCovered (ok : Good w) {a : Attempt}
    (unheld : ∀ i pos c, a = .use i pos → w.credits[i]? = some c → live c.status = false)
    (moved : (settle w a).balance ≠ w.balance) : held (settle w a) ≤ (settle w a).balance := by
  cases h : settle? w a with
  | none => simp [settle, h] at moved
  | some v =>
    obtain ⟨i, c, _, hc, _, _, _, _, covers⟩ := granted ok h
    rw [show settle w a = v by simp [settle, h]] at moved ⊢
    exact (covers fun pos e => unheld i pos c e hc).resolve_left moved

/-! ## When an attempt changes nothing, and what it changes -/

-- Behind an earlier use of the same credit that is not settled.
theorem deferred {u e : Use} (hc : w.credits[i]? = some c)
    (hu : c.pending.find? (fun x => x.pos == u.pos) = some u) (he : e ∈ c.pending)
    (earlier : e.pos < u.pos) : settle w (.use i u.pos) = w := by
  have : c.pending.any (fun e => decide (e.pos < u.pos)) = true :=
    List.any_eq_true.mpr ⟨e, he, by simpa using earlier⟩
  simp only [settle, settle?, hc, Option.bind_some, settleCredit, hu, this, ite_true,
    Option.map_none, Option.getD_none]

theorem stays (ok : Good w) (a : Attempt) : settle w a = w ↔ settle? w a = none := by
  cases h : settle? w a with
  | none => simp [settle, h]
  | some v =>
    obtain ⟨i, c, d, hc, hv, _, _, ne, _⟩ := granted ok h
    simp only [settle, h, Option.getD_some, reduceCtorEq, iff_false]
    rintro rfl
    have := (List.getElem?_eq_some_iff.mp hc).1
    rw [hv, List.getElem?_set_self this] at hc
    exact ne (Option.some.inj hc)

-- A purchase's charge, whatever its headroom: a live one is measured against
-- the balance alone.
theorem chargeRefused (ok : Good w) (hc : w.credits[i]? = some c) (hp : c.pending = u :: later)
    (rows : c.rows = []) : settle w (.use i u.pos) = w ↔
      w.balance < (if live c.status then 0 else others w c) + 10 * (charge c.terms : Int) := by
  have pos := (ok c (List.mem_of_getElem? hc)).cents
  have : charge c.terms ≠ 0 := by unfold charge credits; split <;> omega
  rw [stays ok, useFirst ok hc hp rows, Option.map_eq_none_iff, debit_none (by omega)]
  simp [this]

theorem remainderRefused (ok : Good w) (hc : w.credits[i]? = some c) (hp : c.pending = u :: later)
    (rows : c.rows ≠ []) : settle w (.use i u.pos) = w ↔
      next c u ≠ 0 ∧ w.balance < others w c + 10 * next c u := by
  rw [stays ok, useLater ok hc hp rows, Option.map_eq_none_iff,
    debit_none (next_nonneg (ok c (List.mem_of_getElem? hc)) u)]
  simp

theorem headroomRefused (ok : Good w) (hc : w.credits[i]? = some c) : settle w (.headroom i) = w ↔
      owing c = 0 ∨ w.balance < held w + 10 * (owing c : Int) := by
  by_cases owes : owing c = 0
  · simp [settle, settle?, hc, retryCredit, owes]
  · rw [stays ok, retried ok hc owes, Option.map_eq_none_iff, debit_none (by omega)]
    simp [owes]

-- The charge is covered and the headroom is not: the purchase is settled.
theorem chargeOnly (ok : Good w) (hc : w.credits[i]? = some c) (hp : c.pending = u :: later)
    (rows : c.rows = []) {over : Nat} (some' : over ≠ 0) (he : excess c.terms u.value = some over)
    (paid : (if live c.status then 0 else others w c) + 10 * (charge c.terms : Int) ≤ w.balance)
    (short : w.balance - 10 * (charge c.terms : Int) < others w c + 10 * (over : Int)) :
    settle w (.use i u.pos) = ⟨w.balance - 10 * (charge c.terms : Int), w.credits.set i
      ⟨c.terms, .consumed, [(u.pos, some u.value)], over, [.purchase], later⟩⟩ := by
  have h1 : debit w.balance (others w c) (charge c.terms) false (live c.status) =
      some (w.balance - 10 * (charge c.terms : Int)) := by grind [debit]
  have h2 : debit (w.balance - 10 * (charge c.terms : Int)) (others w c) over false false = none :=
    (debit_none (by omega)).mpr (by simp; omega)
  simp [settle, useFirst ok hc hp rows, h1, he, some', h2, used, rows]

/-! ## Any number of attempts -/

theorem history (ok : Good w) (as : List Attempt) : net (run w as) = net w ∧ Good (run w as) := by
  induction as generalizing w with
  | nil => exact ⟨rfl, ok⟩
  | cons a as ih =>
    obtain ⟨eq, good⟩ := conserved ok a
    exact ⟨(ih good).1.trans eq, (ih good).2⟩

def Settled (w : Wallet) : Prop := ∀ c ∈ w.credits, c.pending = [] ∧ owing c = 0

theorem owes_nothing (h : Settled w) : owed w = 0 := by
  have zero : ∀ l : List Credit, (∀ c ∈ l, c.pending = [] ∧ owing c = 0) →
      total (fun c => (owing c : Int)) l = 0 ∧ total dues l = 0 ∧ total covered l = 0 := by
    intro l
    induction l <;> grind [total, dues, covered]
  simp [owed, zero _ h]

theorem settledExactly (ok : Good w) (as : List Attempt) (done : Settled (run w as)) :
    owed (run w as) = 0 ∧
      (run w as).balance - held (run w as) = w.balance - held w - owed w := by
  have zero := owes_nothing done
  have := (history ok as).1
  unfold net at this
  exact ⟨zero, by omega⟩

theorem debits (ok : Good w) (as : List Attempt) (done : Settled (run w as)) :
    w.balance - (run w as).balance = owed w + (held w - held (run w as)) := by
  have := (settledExactly ok as done).2
  omega

/-! ## A wallet that is not overdrawn pays everything it owes -/

theorem debit_pays {balance held amount : Int} (wasHeld : Bool) (h0 : 0 ≤ amount) (h1 : 0 ≤ held)
    (h2 : held + 10 * amount ≤ balance) :
    debit balance held amount false wasHeld = some (balance - 10 * amount) := by
  grind [debit]

-- What the balance has beside the other credits' holds covers this one's load.
theorem room (ok : Good w) (enough : 0 ≤ net w) (hc : w.credits[i]? = some c) :
    0 ≤ others w c ∧ others w c + load c ≤ w.balance := by
  rw [net_load ok] at enough
  have := total_rest (f := hold) (g := load) (fun x hx => by
    have := load_hold (ok x hx)
    omega) hc
  simp only [others, held]
  omega

theorem pays (ok : Good w) (enough : 0 ≤ net w) (hc : w.credits[i]? = some c) :
    (∀ u later, c.pending = u :: later → ∃ left d, settle? w (.use i u.pos) =
      some ⟨left, w.credits.set i d⟩ ∧ d.pending = later ∧ d.unpaid = c.unpaid) ∧
    (owing c ≠ 0 → ∃ left d, settle? w (.headroom i) =
      some ⟨left, w.credits.set i d⟩ ∧ d.pending = c.pending ∧ d.unpaid = 0) := by
  have sound := ok c (List.mem_of_getElem? hc)
  have small := load_hold sound
  obtain ⟨free, fit⟩ := room ok enough hc
  constructor
  · intro u later hp
    have cost := load_next sound hp
    have tail := behind_nonneg c.terms later
    by_cases rows : c.rows = []
    · simp only [next, first_none.mpr rows] at cost
      have h1 := debit_pays (balance := w.balance) (amount := charge c.terms) (live c.status)
        (by omega) free (by omega)
      have h2 := debit_pays (balance := w.balance - 10 * (charge c.terms : Int))
        (amount := ((excess c.terms u.value).getD 0 : Nat)) false (by omega) free (by omega)
      simp only [useFirst ok hc hp rows, h1, h2, Option.map_some, (sound.fresh rows).2]
      split <;> exact ⟨_, _, rfl, rfl, rfl⟩
    · have h1 := debit_pays (balance := w.balance) false (next_nonneg sound u) free (by omega)
      rw [useLater ok hc hp rows, h1]
      exact ⟨_, _, rfl, rfl, rfl⟩
  · intro owes
    have h := debit_pays (balance := w.balance) (held := held w) (amount := owing c) false
      (by omega) (by unfold others at free; omega) (by unfold others at fit; omega)
    rw [retried ok hc owes, h]
    exact ⟨_, _, rfl, rfl, rfl⟩

/-! ## What fails without each rule -/

-- A purchase settled at 14, and two uses before it read since.
def twoLate : Wallet :=
  ⟨2000, [⟨sixDollars, .consumed, [(14, some (mana 204))], 0, [.purchase],
    [⟨12, mana 102⟩, ⟨13, mana 102⟩]⟩]⟩

-- Pricing every unread use by the settled one, as if none came before it.
def eachBySettled (c : Credit) : Int := total (next c) c.pending
def netBySettled (w : Wallet) : Int :=
  w.balance - held w - max 0 (10 * total eachBySettled w.credits - total covered w.credits)

-- It asks for the settled use's price twice, and the first settlement gives
-- one of them back.
theorem countedTwice : total eachBySettled twoLate.credits = 124 ∧ owed twoLate = 930 ∧
    netBySettled twoLate = 760 ∧ netBySettled (settle twoLate (.use 0 12)) = 1070 := by decide

-- `reserve_credit_group`, given the debts it takes from the balance.
def reserve (w : Wallet) (t : Terms) (debts : Int) : Option Wallet :=
  if (t.cents : Int) ≤ w.balance - debts - held w then
    some { w with credits := ⟨t, .authorized, [], 0, [], []⟩ :: w.credits }
  else none

-- A live purchase whose first use consumed 29 credits of headroom, not
-- settled yet, in a wallet of 100 credits.
def indebted : Wallet := ⟨1000, [⟨sixDollars, .authorized, [], 0, [], [⟨1, mana 300⟩]⟩]⟩

-- Taking only the holds from the balance lends out what the next pass has to
-- debit, and that debit is refused for as long as the pledge holds.
theorem lentTwice :
    let more := { sixDollars with cents := 400 }
    let pledged := (reserve indebted more 0).getD indebted
    let after := run pledged [.use 1 1, .headroom 1]
    reserve indebted more (owed indebted) = none ∧ net pledged = -290 ∧
      owed after = 290 ∧ settle after (.headroom 1) = after ∧ held after = after.balance := by
  decide

end Debt
#print axioms Debt.sameHold
#print axioms Debt.deferred
#print axioms Debt.chargeOnly
#print axioms Debt.holdsCovered
#print axioms Debt.chargeRefused
#print axioms Debt.remainderRefused
#print axioms Debt.headroomRefused
#print axioms Debt.conserved
#print axioms Debt.history
#print axioms Debt.settledExactly
#print axioms Debt.debits
#print axioms Debt.pays
#print axioms Debt.countedTwice
#print axioms Debt.lentTwice
