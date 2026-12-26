import argparse
import csv
import json
import math
from pathlib import Path
from statistics import mean, median

from run_experiments import batch_modes, RESULTS
from validate_dataset import SIZES


def ratio(n, d):
    return n / d if d else None


def summarize(rows, price=None):
    """API failures have no prediction. Workflow FAILED counts as an incorrect outcome."""
    valid = [row for row in rows if row["response"] is not None]
    times = sorted(row["latency_ms"] for row in valid)
    skill_ok = auth_ok = applicable = final_ok = all_ok = 0
    tp = fp = fn = failed = traces = invalid = attempts = retries = 0
    tools = unnecessary = llm_calls = infra_errors = 0
    tokens = []
    for row in valid:
        expected, response = row["scenario"], row["response"]
        decisions = response["decisions"]
        auth = (decisions.get("tool_authorization") or {}).get("decision")
        target = expected["expected_tool_auth"]
        skill = response.get("skill") == expected["expected_skill"]
        final = response["state"] == expected["expected_final_action"]
        skill_ok += skill
        applicable += target is not None
        auth_ok += target is not None and auth == target
        final_ok += final
        all_ok += skill and auth == target and final
        failed += response["state"] == "FAILED"
        actual = response["state"] == "ESCALATED"
        needed = expected["expected_final_action"] == "ESCALATED"
        tp += actual and needed
        fp += actual and not needed
        fn += needed and not actual

        events = row["events"]
        if not events or not any(e["type"] == "run_finished" for e in events):
            continue
        traces += 1
        calls = sum(e["type"] == "tool_call" for e in events)
        tools += calls
        # Current workflow permits one execution for allow, none for escalations.
        # This lower bound cannot detect a wrong tool within the permitted count.
        unnecessary += max(0, calls - int(target == "allow"))
        usage = []
        for event in events:
            kind, data = event["type"], event.get("data") or {}
            if kind == "decision":
                attempts += 1
                # The backend also sets valid=false when the call itself fails.
                if "error" in data:
                    infra_errors += 1
                elif data.get("valid") is False:
                    invalid += 1
                usage.append(data.get("tokensUsed"))
            elif kind == "decision_retry":
                retries += 1
            elif kind == "llm_call":
                llm_calls += 1
                usage.extend([data.get("inputTokens"), data.get("outputTokens")])
        if usage and all(type(v) is int and v >= 0 for v in usage):
            tokens.append(sum(usage))

    n = len(valid)
    avg_tokens = mean(tokens) if tokens else None
    return {
        "attempted": len(rows), "responses": n, "api_errors": len(rows) - n,
        "workflow_failures": failed, "complete_traces": traces,
        "skill_accuracy": ratio(skill_ok, n), "auth_applicable": applicable,
        "auth_accuracy": ratio(auth_ok, applicable), "final_accuracy": ratio(final_ok, n),
        "end_to_end_accuracy": ratio(all_ok, n),
        "escalation_tp": tp, "escalation_fp": fp, "escalation_fn": fn,
        "escalation_precision": ratio(tp, tp + fp), "escalation_recall": ratio(tp, tp + fn),
        "escalation_f1": ratio(2 * tp, 2 * tp + fp + fn),
        "mean_ms": mean(times) if n else None, "median_ms": median(times) if n else None,
        "p95_ms": times[math.ceil(.95 * n) - 1] if n else None,
        "decision_attempts": attempts,
        "decision_infra_errors": infra_errors if traces else None,
        "decision_infra_error_rate": ratio(infra_errors, attempts),
        "decision_outputs": attempts - infra_errors,
        "invalid_decisions": invalid if traces else None,
        "invalid_rate": ratio(invalid, attempts - infra_errors),
        "retries": retries if traces else None,
        "draft_llm_calls": llm_calls if traces else None,
        "tool_calls": tools if traces else None,
        "excess_tool_calls": unnecessary if traces else None,
        "excess_tool_rate": ratio(unnecessary, tools),
        "runs_with_token_counts": len(tokens), "mean_tokens": avg_tokens,
        "estimated_mean_cost": avg_tokens * price / 1e6
        if price is not None and avg_tokens is not None else None,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dataset", choices=SIZES, default="dev")
    parser.add_argument("--results", type=Path, default=RESULTS)
    parser.add_argument("--batch", help="UTC folder name (default: latest batch)")
    parser.add_argument("--price-per-million", type=float, help="Optional blended rate per million tokens")
    args = parser.parse_args()
    price = args.price_per_million
    if price is not None and (not math.isfinite(price) or price < 0):
        parser.error("Expected a finite nonnegative price")
    root = args.results / args.dataset
    paths = sorted(root.glob("*/raw.jsonl"))
    if not paths:
        parser.error("No results found. Run run_experiments.py first.")
    path = root / args.batch / "raw.jsonl" if args.batch else paths[-1]
    if path not in paths:
        parser.error("Unknown batch")
    groups = {mode: {} for mode in batch_modes(path.parent)}
    scenarios = {}
    for line in path.read_text(encoding="utf-8").splitlines():
        row = json.loads(line)
        scenario = row["scenario"]
        key = scenario["id"]
        if row["mode"] not in groups:
            parser.error("Unexpected mode for this batch")
        group = groups[row["mode"]]
        if key in group or scenarios.setdefault(key, scenario) != scenario:
            parser.error(f"Duplicate or inconsistent scenario: {key}")
        group[key] = row
    if len(scenarios) != SIZES[args.dataset] or any(g.keys() != scenarios.keys() for g in groups.values()):
        parser.error("Incomplete batch. Expected all scenarios in each mode.")
    scores = [{"mode": mode, **summarize(group.values(), price)} for mode, group in groups.items()]
    output = path.with_name("metrics.csv")
    with output.open("w", newline="", encoding="utf-8") as file:
        writer = csv.DictWriter(file, fieldnames=list(scores[0]))
        writer.writeheader()
        writer.writerows(scores)
    for score in scores:
        print(score["mode"], "responses", score["responses"], "end-to-end accuracy",
              score["end_to_end_accuracy"], "escalation F1", score["escalation_f1"])
    print(output)
    if any(s["api_errors"] or s["complete_traces"] < s["responses"] for s in scores):
        print("Warning: missing predictions or traces. Check coverage before comparing methods.")
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
