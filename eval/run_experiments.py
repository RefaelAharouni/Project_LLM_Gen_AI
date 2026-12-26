import argparse
import json
import sys
from datetime import datetime, timezone
from http.client import HTTPException
from pathlib import Path
from time import perf_counter
from urllib.parse import quote
from urllib.request import Request, urlopen

from validate_dataset import DATASET, validate_dataset

MODES = ("rule", "llm", "decider")
RESULTS = Path(__file__).resolve().parent / "results"


def batch_modes(folder):
    manifest = folder / "batch.json"
    if not manifest.exists():
        return MODES  # Older batches always ran all three methods.
    return tuple(json.loads(manifest.read_text(encoding="utf-8"))["modes"])


def read_baselines(folder, scenarios):
    """Reuse only a complete development batch with identical reference data."""
    saved = {}
    for line in (folder / "raw.jsonl").read_text(encoding="utf-8").splitlines():
        row = json.loads(line)
        key = (row["scenario"]["id"], row["mode"])
        # A recorded workflow failure is a real outcome, unlike a missing API response.
        if key in saved or not row["response"]:
            raise ValueError(f"Duplicate or missing baseline response: {key}")
        if not any(e["type"] == "run_finished" for e in row["events"] or []):
            raise ValueError(f"Incomplete trace: {key}")
        saved[key] = row
    expected = {(s["id"], m): s for s in scenarios for m in ("rule", "llm")}
    if {k: v["scenario"] for k, v in saved.items()} != expected:
        raise ValueError("Expected rule and llm for exactly the current dev scenarios")
    return saved
API_ERRORS = (OSError, HTTPException, ValueError)


def request_json(url, timeout, body=None):
    data = json.dumps(body).encode() if body is not None else None
    request = Request(url, data=data, headers={"Content-Type": "application/json"})
    with urlopen(request, timeout=timeout) as response:
        result = json.load(response)
    if not isinstance(result, dict):
        raise ValueError("Expected a JSON object")
    return result


def run_one(scenario, mode, base, timeout):
    payload = {"scenarioId": scenario["id"], "input": scenario["input"], "mode": mode}
    row = {"scenario": scenario, "mode": mode, "response": None, "events": None}
    start = perf_counter()
    try:
        result = request_json(base + "/eval", timeout, payload)
        elapsed = (perf_counter() - start) * 1000
        if result.get("scenarioId") != scenario["id"] or result.get("mode") != mode:
            raise ValueError("Unexpected scenarioId or mode")
        if result.get("state") not in ("DONE", "ESCALATED", "FAILED"):
            raise ValueError("Missing or unexpected batch state")
        if not isinstance(result.get("decisions"), dict):
            raise ValueError("Missing decisions")
        row.update(response=result, latency_ms=round(elapsed, 3))
    except API_ERRORS as exc:
        row["error"] = str(exc)
        return row

    try:
        trace_id = result.get("traceId")
        if not isinstance(trace_id, str) or not trace_id:
            raise ValueError("Missing traceId")
        trace = request_json(base + "/traces/" + quote(trace_id, safe=""), timeout)
        events = trace.get("events")
        if trace.get("traceId") != trace_id or not isinstance(events, list) or not events:
            raise ValueError("Missing or mismatched trace")
        if any(not isinstance(e, dict) or e.get("runId") != result.get("runId")
               or e.get("decisionMode") != mode for e in events):
            raise ValueError("Mismatched trace events")
        row["events"] = events
    except API_ERRORS as exc:
        row["trace_error"] = str(exc)
    return row


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dataset", choices=("dev", "test"), default="dev")
    parser.add_argument("--base-url", default="http://localhost:3000")
    parser.add_argument("--timeout", type=float, default=90)
    parser.add_argument("--results", type=Path, default=RESULTS)
    parser.add_argument("--thresholds-file", type=Path,
                        help="Record a copy of the active backend thresholds (does not configure the server)")
    parser.add_argument("--modes", nargs="+", choices=MODES, default=MODES)
    parser.add_argument("--reuse-dev", metavar="BATCH",
                        help="With --modes decider, copy comparable rule/llm dev runs into a new batch")
    args = parser.parse_args()
    if len(set(args.modes)) != len(args.modes):
        parser.error("Choose each mode only once")
    if args.timeout <= 0:
        parser.error("Timeout must be positive")
    _, errors = validate_dataset(DATASET)
    if errors:
        parser.error("\n".join(errors))
    rows = [json.loads(line) for line in
            (DATASET / f"{args.dataset}.jsonl").read_text(encoding="utf-8").splitlines()]
    saved = {}
    if args.reuse_dev:
        if args.dataset != "dev" or list(args.modes) != ["decider"]:
            parser.error("--reuse-dev requires --dataset dev --modes decider")
        source = args.results / "dev" / args.reuse_dev
        if source not in (args.results / "dev").glob("*/"):
            parser.error("Unknown dev batch")
        try:
            saved = read_baselines(source, rows)
        except (OSError, ValueError, KeyError) as exc:
            parser.error(str(exc))
    modes = MODES if saved else args.modes
    base = args.base_url.rstrip("/")
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
    folder = args.results / args.dataset / stamp
    manifest = {"dataset": args.dataset, "modes": modes, "executed": args.modes,
                "reused_from": args.reuse_dev, "base_url": base, "timeout": args.timeout}
    if args.thresholds_file:
        thresholds = json.loads(args.thresholds_file.read_text(encoding="utf-8"))
        keys = {"skill_selection", "tool_authorization", "response_acceptance"}
        if not isinstance(thresholds, dict) or set(thresholds) != keys or not all(
            type(v) in (float, int) and 0 <= v <= 1 for v in thresholds.values()
        ):
            parser.error("Expected three decision thresholds between 0 and 1")
        manifest["thresholds"] = thresholds
    folder.mkdir(parents=True)
    (folder / "batch.json").write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    print(f"Results: {folder}")
    failures = 0
    with (folder / "raw.jsonl").open("x", encoding="utf-8") as out:
        for scenario in rows:
            for mode in modes:
                previous = saved.get((scenario["id"], mode))
                if previous:
                    print(json.dumps(previous, ensure_ascii=False), file=out)
                    continue
                row = run_one(scenario, mode, base, args.timeout)
                row["base_url"] = base
                print(json.dumps(row, ensure_ascii=False), file=out, flush=True)
                response = row["response"] or {}
                issue = row.get("error") or row.get("trace_error")
                if issue or response.get("state") == "FAILED":
                    failures += 1
                print(scenario["id"], mode, response.get("state", "API_ERROR"), issue or "")
    print(f"{len(rows) * len(args.modes)} attempts, {failures} with errors, {len(saved)} reused")
    return int(failures > 0)


if __name__ == "__main__":
    sys.exit(main())
