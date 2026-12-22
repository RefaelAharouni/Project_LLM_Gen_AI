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
    args = parser.parse_args()
    if args.timeout <= 0:
        parser.error("Timeout must be positive")
    _, errors = validate_dataset(DATASET)
    if errors:
        parser.error("\n".join(errors))
    rows = (DATASET / f"{args.dataset}.jsonl").read_text(encoding="utf-8").splitlines()
    base = args.base_url.rstrip("/")
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
    folder = args.results / args.dataset / stamp
    folder.mkdir(parents=True)
    print(f"Results: {folder}")
    failures = 0
    with (folder / "raw.jsonl").open("x", encoding="utf-8") as out:
        for line in rows:
            scenario = json.loads(line)
            for mode in MODES:
                row = run_one(scenario, mode, base, args.timeout)
                row["base_url"] = base
                print(json.dumps(row, ensure_ascii=False), file=out, flush=True)
                response = row["response"] or {}
                issue = row.get("error") or row.get("trace_error")
                if issue or response.get("state") == "FAILED":
                    failures += 1
                print(scenario["id"], mode, response.get("state", "API_ERROR"), issue or "")
    print(f"{len(rows) * len(MODES)} attempts, {failures} with errors")
    return int(failures > 0)


if __name__ == "__main__":
    sys.exit(main())
