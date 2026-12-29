module
prelude
public import Trusted.MirSemantics

@[expose] public section
namespace Spec
open Trusted.MirAst Trusted.MirSemantics

-- A returned prefix must advance from the requested start and fit the signed database cursor.
def allowed (started bounded storable : Bool) : Bool :=
  !(!started || !bounded || !storable)

def call (a b c : Bool) : Query :=
  { args := [.bool a, .bool b, .bool c] }

def result (a b c : Bool) : TerminalOut :=
  .returned ⟨.bool (allowed a b c), ⟨[]⟩⟩

noncomputable def correct (program : Program) (a b c : Bool) : Prop :=
  let entry := entryProgForBody program 0
  let q := call a b c
  let expected := result a b c
  SatisfiesPost entry q (fun out => out = expected) ∧
    (¬ Diverges entry q) ∧ Behavior entry q expected

noncomputable def specs : Specs :=
  ⟨fun _ _ => True, fun p => ∀ a b c, correct p a b c⟩

end Spec
end
