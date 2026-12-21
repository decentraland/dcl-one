module
prelude
public import Expected
import Anneal.MirWp

namespace Proof
open Trusted.MirAst Trusted.MirSemantics Anneal.MirWp

set_option maxRecDepth 4096 in
set_option maxHeartbeats 10000000 in
theorem execution (a b c d e : Bool) :
    execProg (entryProgForBody Captured.program 0) 64 (Spec.call a b c d e)
      (fun out => out = Spec.result a b c d e) := by
  cases a <;> cases b <;> cases c <;> cases d <;> cases e <;> rfl

theorem correct (a b c d e : Bool) : Spec.correct Captured.program a b c d e := by
  have ⟨post, terminates, out, returned, result⟩ :=
    wellFormed_and_spec_of_wp (entryProgForBody Captured.program 0)
      (Spec.call a b c d e) 64 (fun out => out = Spec.result a b c d e)
      (wpProg_of_execProg (execution a b c d e))
  exact ⟨post, terminates, result ▸ returned⟩

public theorem verify : Expected.claim := by
  refine ⟨rfl, rfl, rfl, rfl, rfl, rfl, ?_, correct⟩
  intro id body found
  cases id with
  | succ id => cases found
  | zero =>
    have same : Captured.program.bodies[0] = body := Option.some.inj found
    subst body
    refine ⟨found, rfl, ?_⟩
    intro args valid _
    change checkArgsMatch args [.bool, .bool, .bool, .bool, .bool] = true at valid
    simp only [checkArgsMatch_cons_iff, checkArgsMatch_nil_iff, checkVal_bool_iff] at valid
    let ⟨v₁, rest₁, e₁, ⟨a, a₁⟩, v₂, rest₂, e₂, ⟨b, a₂⟩,
      v₃, rest₃, e₃, ⟨c, a₃⟩, v₄, rest₄, e₄, ⟨d, a₄⟩, v₅, rest₅, e₅, ⟨e, a₅⟩, nil⟩ := valid
    subst args
    subst rest₁
    subst rest₂
    subst rest₃
    subst rest₄
    subst rest₅
    subst v₁
    subst v₂
    subst v₃
    subst v₄
    subst v₅
    exact (correct a b c d e).1.1
end Proof
