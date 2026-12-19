"""Negative controls for the receipt and Lean axiom gates."""
import copy
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from verify import WORK, audit_axioms, check_options, receipt


def reject(label, check, *args):
    try:
        check(*args)
    except SystemExit as exc:
        if not isinstance(exc.code, str) or not exc.code:
            raise
        print("Rejected", label, exc)
    else:
        raise ValueError("Invalid evidence accepted: " + label)


for axiom in ["sorryAx", "Unreviewed.fact"]:
    reject(axiom, audit_axioms, f"'test' depends on axioms: [propext, {axiom}]", {"test"})
reject("missing root", audit_axioms, "", {"test"})
base = WORK / "normalization.json"
receipt("normalization", base)
reject("wrong unit", receipt, "shop", base)
reject("kernel bypass", check_options, "set_option debug.skipKernelTC true")
with TemporaryDirectory() as folder:
    original = json.loads(base.read_text())
    for name in ["crate", "file", "root", "production", "Spec", "Proof", "axioms", "unfinished", "taint", "body", "unselected"]:
        data = copy.deepcopy(original)
        if name == "crate":
            data["configuration"]["crate_name"] = "other"
        elif name == "root":
            data["scope"]["roots"] = ["other"]
        elif name == "file":
            data["sources"][0]["relative_path"] = "other.rs"
        elif name == "production":
            data["sources"][0]["sha256"] = "0" * 64
        elif name in ["Spec", "Proof"]:
            entry, = [s for s in data["audit"]["sources"] if s["module"] == name]
            entry["sourceSha256"] = "0" * 64
        elif name == "axioms":
            data["audit"]["axioms"].append("Fake.axiom")
        elif name == "unfinished":
            data["audit"]["sorryDeclarations"].append("missing")
        elif name == "taint":
            data["taint_reasons"].append("unconfined")
        elif name == "unselected":
            data["census"].append(dict(required=True, selected=False, path="extra", kind="Fn"))
        else:
            data["selected"][0]["path"] = "unrelated"
        mutant = Path(folder) / "mutant.json"
        mutant.write_text(json.dumps(data))
        reject(name, receipt, "normalization", mutant)
