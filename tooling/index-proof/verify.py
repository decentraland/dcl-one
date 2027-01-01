"""Local and CI checks for the indexer proof suite. Run from any directory."""
import argparse
import hashlib
import json
import os
import re
import subprocess
import sys
from pathlib import Path

import guards
import inputs
import staged

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
WORK = ROOT / ".agent-work/index-proof"
MARKET = ROOT / "services/catalyst/shop/src/market"
CHAIN = ROOT / "services/catalyst/chain-index/src"
LAND = ROOT / "services/catalyst/land-authz/src"
CREDITS = ROOT / "services/catalyst/shop/src/credits"
RENTALS = ROOT / "services/catalyst/shop/src/rentals"
UNITS = {
    "normalization": (HERE / "normalization", CHAIN / "normalization.rs", "advance", "normalization_decision"),
    "land": (HERE, LAND / "publication.rs", "may_read", "land_publication"),
    "shop": (HERE / "shop", MARKET / "publication.rs", "eligible", "shop_publication"),
    "checkpoint": (HERE / "checkpoint", MARKET / "checkpoint.rs", "matches", "checkpoint_decision"),
    "ordered": (HERE / "ordered", CHAIN / "runtime/ordered.rs", "follows", "ordered_decision"),
    "coverage": (HERE / "coverage", CHAIN / "runtime/coverage.rs", "fits", "coverage_decision"),
}
BASELINE = HERE / "sources.sha256"
ALLOWED = {"propext", "Quot.sound", "Classical.choice"}
TLC_SHA = "936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88"


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def require(condition, message):
    if not condition:
        raise SystemExit(message)


def drift(record):
    entries = inputs.reviewed()
    if record:
        BASELINE.write_text("".join(f"{value}  {key}\n" for key, value in sorted(entries.items())))
        return
    saved = {k: v for v, k in (line.split("  ") for line in BASELINE.read_text().splitlines())}
    changed = sorted(k for k in entries.keys() | saved.keys() if entries.get(k) != saved.get(k))
    require(not changed, "Review model correspondence before --record:\n" + "\n".join(changed))


def receipt(unit, path):
    directory, source, name, crate = UNITS[unit]
    r = json.loads(path.read_text())
    require(r["schema_version"] == 3 and r["status"] == "selected_unit_verified"
            and r["taint_reasons"] == [] and r["spec_warnings"] == []
            and r["elaboration_sandbox"] in {"linux_landlock_seccomp", "linux_bwrap"},
            "Expected untainted contained selected-unit verification")
    require(r["scope"] == {"kind": "selected_unit", "roots": [name]}
            and [body["path"] for body in r["selected"]] == [name]
            and r["configuration"]["crate_name"] == crate
            and r["sources"] == [{"relative_path": source.name,
                                  "sha256": sha(source)}],
            "Receipt does not match the production function")
    expected = {"KEEP": 0, "REPEAT": 1, "REJECT": 2} if unit == "normalization" else {}
    outside = [entry for entry in r["census"] if entry["required"] and not entry["selected"]]
    require(len(outside) == len(expected) and {entry["path"] for entry in outside} == set(expected)
            and all(entry["kind"].startswith("Const ") for entry in outside),
            "Unexpected unverified definitions")
    for constant, value in expected.items():
        require(f"pub const {constant}: u8 = {value};" in source.read_text().splitlines(),
                "Review the action encoding")
    request = json.loads((directory / "request.json").read_text())
    require(request == {
        "schema_version": 1,
        "compilation": {"source_root": os.path.relpath(source.parent, directory),
                        "crate_root": source.name, "crate_name": crate, "source_files": [source.name]},
        "scope": r["scope"],
        "proof": {"source_root": ".", "sources": [
            {"module": "Spec", "path": "Spec.lean", "role": "specification"},
            {"module": "Proof", "path": "Proof.lean", "role": "proof"}]}},
        "Unexpected verification request")
    audit = r["audit"]
    for module in ["Spec", "Proof"]:
        hashes = [s["sourceSha256"] for s in audit["sources"] if s["module"] == module]
        require(hashes == [sha(directory / (module + ".lean"))], "Stale " + module)
    require(audit["theorem"] == "Proof.verify" and audit["specification"] == "Spec.specs"
            and audit["expected"] == "Expected.claim" and audit["sorryDeclarations"] == []
            and set(audit["axioms"]) <= ALLOWED and "con-ron" in audit["kernelsPassed"]
            and audit["exactType"] is True
            and audit["replayedDeclarations"] > 0, "Unaccepted proof evidence")
    print(unit, name, r["elaboration_sandbox"], audit["replayedDeclarations"], "declarations")


def evidence():
    drift(False)
    files = [BASELINE, WORK / "Bounds.rs", WORK / "Runtime.rs", ROOT / ".github/workflows/index-verification.yml",
             ROOT / ".github/workflows/development.yml"]
    files.extend(ROOT / entry.split("  ", 1)[1] for entry in BASELINE.read_text().splitlines())
    for unit in UNITS:
        path = WORK / (unit + ".json")
        receipt(unit, path)
        files.append(path)
    manifest = {str(f.relative_to(ROOT)): sha(f) for f in sorted(files)}
    (WORK / "evidence.json").write_text(json.dumps(manifest, indent=2) + "\n")
    print("Bound", len(manifest), "inputs and receipts")


def audit_axioms(output, roots):
    checked = re.findall(r"^'([^']+)' (?:depends on axioms: \[([^\]]*)\]|does not depend on any axioms)$",
                         output, re.M)
    require({name for name, _ in checked} == set(roots) and len(checked) == len(roots),
            "Missing or unexpected theorem checks")
    for name, axioms in checked:
        require(not axioms or set(axioms.split(", ")) <= ALLOWED, "Unexpected axiom in " + name)


def check_options(text):
    require(not re.search(r"\bdebug\s*\.", text), "Debug options are forbidden in Lean proofs")


def models():
    for path in HERE.rglob("*"):
        if path.suffix in {".lean", ".in"} and path.is_file():
            check_options(path.read_text())
    spec = (HERE / "normalization/Spec.lean").read_text()
    definition = spec[spec.index("def transition"):spec.index("def call")]
    for unit in ["ordered", "coverage", "checkpoint", "land"]:
        spec = (UNITS[unit][0] / "Spec.lean").read_text()
        definition += f"namespace {unit}\n" + spec[spec.index("def allowed"):spec.index("def call")] + f"end {unit}\n"
    (WORK / "Transition.lean").write_text(definition + guards.lean() + staged.lean())
    subprocess.run(["lean", "+leanprover/lean4:v4.36.0", "-DwarningAsError=true",
                    "-o", "Transition.olean", "Transition.lean"], cwd=WORK, check=True)
    required = {
        "Indexer": {"Committee.reorg", "Committee.resume", "Cursor.progress", "Cursor.fenced",
                    "Walker.target", "Walker.minimalRetreat", "Walker.gapFits", "Walker.forwardFits"},
        "Market": {"Market.lastSaleReplay", "Market.ownerReplay", "Market.Bid.reorg",
                   "Market.burn", "Market.bundledTrade", "Market.Bid.reopen"},
        "Lifecycle": {"Lifecycle.agreement"},
        "Protocol": {"Protocol.mergeGroups", "Protocol.normalized", "Protocol.conflict",
                     "Protocol.bounds", "Protocol.clipped", "Protocol.scanAfterCorrect", "Protocol.newest",
                     "Protocol.recover", "Protocol.windowCommit", "Protocol.canPublish",
                     "Protocol.published_index_correct", "Protocol.staleRollback"},
        "Accounting": {"Accounting.cutExact", "Accounting.bounded", "Accounting.conserved",
                       "Accounting.refund", "Accounting.noWrap", "Accounting.saveExact",
                       "Accounting.byCurrency", "Accounting.allocation", "Accounting.refunds",
                       "Accounting.activeRates"},
        "Reversal": {"Reversal.complete", "Reversal.cascade", "Reversal.other"},
        "Ingestion": {"Ingestion.positionOrder", "Ingestion.exactlyOnce", "Ingestion.resume"},
        "Decisions": {"Decisions.positions", "Decisions.range", "Decisions.candidate", "Decisions.landRead"},
        "Authenticated": {"authenticatedCoverage", "Anchored.unique", "Anchored.exactRange"},
        "Normalization": {"Normalize.fieldExact", "Normalize.sticky", "Normalize.complete", "Normalize.rejects", "Normalize.refines"},
        "SqlOperators": {"SQL.whereAndOr", "SQL.ownership", "SQL.grouped", "SQL.nullItemExcluded", "Walker.rates"},
        "Reader": {"Reader.noPending", "Reader.requiredAck", "Reader.safeRead"},
        "Routing": {"Routing.solo", "Routing.grouped", "Routing.clipped", "Routing.decode",
                    "Routing.padded", "Routing.bounded", "Routing.quantityForm",
                    "Routing.mergeTopics", "Routing.compiled"},
        "Adaptive": {"Adaptive.bounded", "Adaptive.adjacent", "Adaptive.confirmed", "Adaptive.probe"},
        "Scheduling": {"Scheduling.recovered", "Scheduling.independent", "Scheduling.fallback",
                       "Scheduling.isolation", "Scheduling.wake", "Scheduling.strict", "Scheduling.deadline", "Scheduling.invalidate"},
        "Admission": {"Admission.endEvidence", "Admission.locked", "Admission.serial",
                      "Admission.settlement", "Admission.interrupted", "Admission.takeover"},
        "VerifiedReads": {"VerifiedReads.page", "VerifiedReads.lookahead", "VerifiedReads.fair",
                          "VerifiedReads.partition", "VerifiedReads.isolated", "VerifiedReads.merged",
                          "VerifiedReads.bracket"},
        "Recovery": {"Recovery.atTip", "Recovery.replay"},
        "Idle": {"Idle.unchanged", "Idle.equivalent", "Idle.invalidates", "Idle.rotation"},
        "Progress": {"Progress.converge", "Progress.capped", "Progress.reset",
                     "Progress.noninterference", "Progress.withheld", "Progress.upgrade", "Progress.blocked"},
        "Persistence": {"Persistence.refused", "Persistence.atomic", "Persistence.snapshot",
                        "Persistence.takeover", "Persistence.migration", "Persistence.write",
                        "Persistence.rewind", "Persistence.branch", "Persistence.stale", "Persistence.cap",
                        "Persistence.fenceAgreement"},
        "Price": {"Price.monotone", "Price.notNegative", "Price.rounding", "Price.headroom", "Price.dust",
                  "Price.unpriced", "Price.billed", "Price.anyOrder", "Price.unpricedOrder",
                  "Price.dustFree", "Price.shareKept", "Price.raisedShare"},
        "Debt": {"Debt.sameHold", "Debt.deferred", "Debt.chargeOnly", "Debt.holdsCovered",
                 "Debt.chargeRefused", "Debt.remainderRefused", "Debt.headroomRefused", "Debt.conserved",
                 "Debt.history", "Debt.settledExactly", "Debt.debits", "Debt.pays", "Debt.countedTwice",
                 "Debt.lentTwice"},
        "Wallet": {"Wallet.ledger", "Wallet.granted", "Wallet.bounded", "Wallet.withinToppedUp",
                   "Wallet.pastExpiry", "Wallet.headroomExceeds", "Wallet.holdEndedEarly", "Wallet.foldTime",
                   "Wallet.unorderedTimes", "Wallet.usedHoldDropped", "Wallet.debtIgnored"},
        "WalletPasses": {"WalletPasses.noneSkipped", "WalletPasses.nextFold",
                         "WalletPasses.keysNeeded", "WalletPasses.otherLease",
                         "WalletPasses.marginNeeded", "WalletPasses.behindTheFold"},
        "Rentals": {"Rentals.incremental", "Rentals.asksAgain", "Rentals.settles", "Rentals.refreshStands",
                    "Rentals.refreshWrites", "Rentals.created", "Rentals.followed", "Rentals.forward",
                    "Rentals.rewinds", "Rentals.givenUp", "Rentals.unsettled", "Rentals.publishedOnly",
                    "Rentals.unguarded"},
        "Land": {"Land.queryReplay", "Land.everyFold", "Land.reorgExact", "Land.accepted",
                 "Land.omissionRefused", "Land.nothingLost", "Land.reread", "Land.neverBack",
                 "Land.onlyUnstored", "Land.repairRights", "Land.repairFills", "Land.Without.stillPublished",
                 "Land.Without.formerOwner", "Land.Without.falseBloom", "Land.Without.partBlock",
                 "Land.Without.unstored"},
        "LandText": set(),
        "Sources": {"Sources.answerCovers", "Sources.neverPast", "Sources.withoutHeader", "Sources.logsFirst",
                    "Sources.servedWhole", "Sources.gapReported", "Sources.grownStillServed"},
        "Repairs": {"Repairs.archiveComplete", "Repairs.progressKept", "Repairs.unexplainedKept",
                    "Repairs.reviewedFromLogs", "Repairs.reviewKept", "Repairs.guessedAfterEmpty"},
    }
    built = {"Transition", "Std"}
    for module, roots in required.items():
        src = HERE / (module + ".lean")
        for dependency in re.findall(r"^import (\w+)", src.read_text(), re.M):
            require(dependency in built, f"Compile {dependency} before {module}")
        built.add(module)
        claims = re.findall(r"^#print axioms (\S+)", src.read_text(), re.M)
        result = subprocess.run(["lean", "+leanprover/lean4:v4.36.0", "-DwarningAsError=true",
                                 "-o", WORK / (module + ".olean"), src.name],
                                env=dict(os.environ, LEAN_PATH=str(WORK)),
                                cwd=HERE, text=True, stdout=subprocess.PIPE)
        print(result.stdout, end="")
        require(result.returncode == 0 and roots <= set(claims), f"Missing Lean checks in {module}")
        audit_axioms(result.stdout, claims)

    for module, path, count, columns, separator in [
        ("ReadCases", MARKET / "index_tests/reader_cases.txt", 162, 5, None),
        ("PayoutCases", MARKET / "sale_fold/payout_cases.txt", 504, 5, None),
        ("QuantityCases", CHAIN / "quantity_cases.txt", 21, 1, "\t"),
        ("PriceCases", CREDITS / "price_cases.txt", 340, 5, " "),
        ("WalletCases", CREDITS / "wallet_cases.txt", 671, 2, "\t"),
        ("RentalCases", RENTALS / "verdict_cases.txt", 734, 9, " "),
        ("MarkerCases", MARKET / "archive_marker_cases.txt", 137, 4, " "),
        ("LandCases", LAND / "tests/land_cases.txt", 311, 3, "\t"),
    ]:
        oracle = subprocess.check_output(
            ["lean", "+leanprover/lean4:v4.36.0", "-DwarningAsError=true", "--run", module + ".lean"],
            env=dict(os.environ, LEAN_PATH=str(WORK)), cwd=HERE, text=True)
        lines = oracle.splitlines()
        keys = {tuple(line.split(separator)[:columns]) for line in lines}
        require(len(keys) == len(lines) == count and path.read_text() == oracle,
                f"Review and regenerate {path} from {module}.lean")

    subprocess.run([sys.executable, HERE / "history.py"], check=True)

def tlc(jar, large):
    require(sha(jar) == TLC_SHA, "Expected the pinned TLC 1.7.4 jar")
    cfg = (HERE / "Publication.cfg").read_text()
    if large:
        cfg = cfg.replace("Head = 3", "Head = 6").replace("Faults = 2", "Faults = 3")
    (WORK / "Publication.cfg").write_text(cfg)
    source = (HERE / "Publication.tla").read_text()
    before, repair = source.split("Repair ==")
    for label, text in [
        ("baseline", source),
        ("mixed snapshots", source.replace("snapshot[2] # snapshot[1]", "rows # snapshot[1]")),
        ("lost fence", source.replace("held = generation /\\", "TRUE /\\")),
        ("unacknowledged repair", before + "Repair ==" +
         repair.replace("pending' = TRUE", "pending' = FALSE", 1)),
    ]:
        (WORK / "Publication.tla").write_text(text)
        proc = subprocess.run(["java", "-XX:+UseParallelGC", "-cp", str(jar.resolve()),
                               "tlc2.TLC", "-workers", "2", "Publication.tla"],
                              cwd=WORK, text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        (WORK / (label.replace(" ", "-") + ".log")).write_text(proc.stdout)
        if label == "baseline":
            require(proc.returncode == 0 and "No error has been found" in proc.stdout, proc.stdout)
            print(proc.stdout.splitlines()[-4:])
        else:
            require(proc.returncode != 0 and "Invariant Safe is violated" in proc.stdout, proc.stdout)
            print("Rejected:", label)


if __name__ == "__main__":
    p = argparse.ArgumentParser()
    choice = p.add_mutually_exclusive_group(required=True)
    choice.add_argument("--record", action="store_true")
    choice.add_argument("--drift", action="store_true")
    choice.add_argument("--evidence", action="store_true")
    choice.add_argument("--models", action="store_true")
    choice.add_argument("--tlc", type=Path)
    choice.add_argument("--receipt", nargs=2, metavar=("UNIT", "PATH"))
    p.add_argument("--large", action="store_true")
    args = p.parse_args()
    WORK.mkdir(parents=True, exist_ok=True)
    if args.evidence:
        evidence()
    elif args.models:
        models()
    elif args.tlc:
        tlc(args.tlc, args.large)
    elif args.receipt:
        receipt(args.receipt[0], Path(args.receipt[1]))
    else:
        drift(args.record)
