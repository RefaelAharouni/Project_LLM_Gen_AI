"""Reads the JSONL traces and prepares them for the screen. No Streamlit here."""
import json
from pathlib import Path

FINAL_STATES = ("DONE", "ESCALATED", "FAILED")


def load_trace(path: Path) -> list[dict]:
    """One JSON object per line, sorted by seq. Raises ValueError if a line is broken."""
    events = []
    for number, line in enumerate(path.read_text(encoding="utf-8").splitlines(), start=1):
        if not line.strip():
            continue
        try:
            event = json.loads(line)
        except json.JSONDecodeError as exc:
            raise ValueError(f"{path.name}, line {number}: broken JSON") from exc
        if not isinstance(event, dict) or "type" not in event:
            raise ValueError(f"{path.name}, line {number}: not a trace event")
        events.append(event)
    if not events:
        raise ValueError(f"{path.name} is empty")
    return sorted(events, key=lambda e: e.get("seq", 0))


def current_state(events: list[dict]) -> str:
    """The state after the last transition we have seen."""
    states = [e["to"] for e in events if e["type"] == "transition" and "to" in e]
    return states[-1] if states else "RECEIVED"


def ticket_of(events: list[dict]) -> str:
    return next((e.get("data", {}).get("ticket", "") for e in events if e["type"] == "run_started"), "")


def decisions_of(events: list[dict], thresholds: dict[str, float]) -> list[dict]:
    """One row per decision, with the confidence next to its threshold."""
    rows = []
    for event in events:
        if event["type"] != "decision":
            continue
        data = event.get("data", {})
        parsed = data.get("parsed") or {}
        confidence = data.get("confidence")
        threshold = thresholds.get(data.get("point"))
        if not data.get("valid"):
            check = "invalid output"
        elif confidence is None:
            check = "no score"
        elif threshold is not None and confidence < threshold:
            check = "below threshold"
        else:
            check = "ok"
        rows.append(
            {
                "Decision": data.get("point"),
                "Try": data.get("attempt", 0) + 1,
                "Choice": parsed.get("skill") or parsed.get("decision") or "none",
                "Confidence": confidence,
                "Threshold": threshold,
                "Check": check,
                "Latency (ms)": data.get("latencyMs"),
            }
        )
    return rows


def describe(event: dict) -> str:
    """One readable sentence per event."""
    data = event.get("data", {})
    kind = event["type"]
    if kind == "run_started":
        return "Request received"
    if kind == "transition":
        reason = f" ({data['reason']})" if data.get("reason") else ""
        return f"{event.get('from')} → {event.get('to')}{reason}"
    if kind == "decision":
        if not data.get("valid"):
            return f"Decision {data.get('point')}: invalid output"
        parsed = data.get("parsed") or {}
        confidence = data.get("confidence")
        score = "no score" if confidence is None else f"confidence {confidence:.2f}"
        return f"Decision {data.get('point')}: {parsed.get('skill') or parsed.get('decision')}, {score}"
    if kind == "decision_retry":
        return f"Decision {data.get('point')}: asked again"
    if kind == "llm_call":
        tokens = (data.get("inputTokens") or 0) + (data.get("outputTokens") or 0)
        return f"The LLM wrote an answer ({tokens} tokens, {data.get('latencyMs')} ms)"
    if kind == "tool_call":
        return f"Tool {data.get('tool')} called (risk: {data.get('risk')})"
    if kind == "tool_result":
        return f"Tool {data.get('tool')} finished"
    if kind == "guard_violation":
        return f"Blocked by a guard: {data.get('reason')}"
    if kind == "human_pause":
        return f"Paused, waiting for a human ({data.get('reason')})"
    if kind == "human_resume":
        return f"Human decision: {data.get('action')}"
    if kind == "error":
        return f"Error: {data.get('message')}"
    if kind == "run_finished":
        return f"Run finished: {data.get('state')}"
    return kind
