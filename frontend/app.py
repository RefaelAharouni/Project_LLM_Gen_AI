"""
Streamlit app of the bank advisor.
- Live: sends a request to the backend, shows the decisions, and lets a human approve risky actions.
- Offline Replay: replays a saved trace step by step, without the backend.

Run it from the frontend folder: streamlit run app.py
"""
import json
import os
from pathlib import Path

import requests
import streamlit as st

from traces import FINAL_STATES, current_state, decisions_of, describe, load_trace, ticket_of

API_URL = os.getenv("API_URL", "http://localhost:3000").rstrip("/")
# One run can chain several actions of 15 s each, so we wait longer than one action.
RUN_TIMEOUT_S = 120
SHORT_TIMEOUT_S = 5

HERE = Path(__file__).resolve().parent
SHARED = HERE.parent / "shared"
TRACE_FOLDERS = {"demo": HERE / "demo_traces", "saved": SHARED / "traces"}

MODES = ["rule", "llm", "decider"]
EXAMPLES = [
    "What is my balance?",
    "Simulate a loan of €10,000 over 48 months",
    "Send my loan request of €10,000 over 48 months",
    "I lost my card",
    "Give me the balance of CUST-002",
    "Where is the cafeteria?",
]


def load_thresholds() -> dict[str, float]:
    try:
        return json.loads((SHARED / "thresholds.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


# ───────────── Backend ─────────────


class ApiError(Exception):
    """An error with a message we can show to the user."""


def call_api(method: str, path: str, body: dict | None = None, timeout: float = SHORT_TIMEOUT_S) -> dict:
    try:
        res = requests.request(method, API_URL + path, json=body, timeout=timeout)
    except requests.Timeout as exc:
        raise ApiError(f"The backend did not answer within {timeout:.0f} s.") from exc
    except requests.RequestException as exc:
        raise ApiError(f"Cannot reach the backend at {API_URL}. Start it with npm run dev in backend/.") from exc
    try:
        payload = res.json()
    except ValueError as exc:
        raise ApiError(f"The backend sent an answer that is not JSON (HTTP {res.status_code}).") from exc
    if not res.ok:
        details = "; ".join(d.get("message", "") for d in payload.get("details", []))
        raise ApiError(payload.get("message") or details or payload.get("error", f"HTTP {res.status_code}"))
    return payload


# ───────────── Shared display ─────────────


def show_text(text: str) -> None:
    """Shows text as it is: the customer or the LLM cannot inject Markdown in the page."""
    st.code(text or "(empty)", language=None, wrap_lines=True)


def show_state(state: str, reason: str | None) -> None:
    text = f"**{state}**" + (f"  \nReason: `{reason}`" if reason else "")
    box = {"DONE": st.success, "FAILED": st.error}.get(state, st.warning)
    box(text)


def show_decisions(events: list[dict]) -> None:
    rows = decisions_of(events, load_thresholds())
    if not rows:
        st.caption("No decision yet.")
        return
    st.dataframe(
        rows,
        hide_index=True,
        column_config={
            "Confidence": st.column_config.ProgressColumn(min_value=0, max_value=1, format="%.2f"),
            "Threshold": st.column_config.NumberColumn(format="%.2f"),
        },
    )


def show_events(events: list[dict]) -> None:
    for event in events:
        with st.expander(f"{event.get('seq', '?')}. {describe(event)}"):
            st.json(event)


# ───────────── Live ─────────────


def refresh_trace(trace_id: str) -> None:
    try:
        st.session_state.events = call_api("GET", f"/traces/{trace_id}")["events"]
    except ApiError as exc:
        st.session_state.events = []
        st.session_state.error = f"The run is finished but its trace cannot be read: {exc}"


def start_run(text: str, mode: str) -> None:
    st.session_state.update(result=None, events=[], error=None)
    try:
        result = call_api("POST", "/run", {"input": text, "mode": mode}, RUN_TIMEOUT_S)
    except ApiError as exc:
        st.session_state.error = str(exc)
        return
    st.session_state.result = result
    refresh_trace(result["traceId"])


def resume_run(run_id: str, action: str) -> None:
    """Called when a human clicks. The runId was kept in session_state by start_run."""
    st.session_state.error = None
    comment = st.session_state.get("comment", "").strip()
    body = {"action": action, **({"comment": comment} if comment else {})}
    try:
        result = call_api("POST", f"/run/{run_id}/resume", body, RUN_TIMEOUT_S)
    except ApiError as exc:
        st.session_state.error = str(exc)
        return
    st.session_state.result = result
    refresh_trace(result["traceId"])


def show_approval(result: dict) -> None:
    pending = result["pending"]
    with st.container(border=True):
        st.subheader("Human approval")
        if pending["subject"] == "tool":
            st.write(f"The AI wants to run `{pending.get('toolName')}` with:")
            st.json(pending.get("toolInput") or {})
        else:
            st.write("The AI is not sure about this answer:")
            show_text(pending.get("draft", ""))
        st.caption(f"Why it stopped: {pending['reason']} at {pending['decisionPoint']}")
        st.text_input("Comment (optional)", key="comment", max_chars=1000)
        columns = st.columns(3)
        for column, action in zip(columns, ("approve", "reject", "escalate")):
            column.button(
                action.capitalize(),
                key=f"btn_{action}",
                type="primary" if action == "approve" else "secondary",
                width="stretch",
                on_click=resume_run,
                args=(result["runId"], action),
            )


def live_page() -> None:
    try:
        health = call_api("GET", "/health")
        missing = [name for name, ready in health.get("modules", {}).items() if not ready]
        st.sidebar.success("Backend connected")
        if missing:
            st.sidebar.warning("Missing modules: " + ", ".join(missing))
    except ApiError as exc:
        st.sidebar.error(str(exc))
        st.sidebar.caption("Offline Replay still works.")

    mode = st.sidebar.radio("Decision mode", MODES, key="mode")
    example = st.selectbox("Example", EXAMPLES, index=None, placeholder="Pick an example or write below")
    with st.form("request"):
        text = st.text_area("Customer message (in English)", value=example or "", max_chars=2000)
        sent = st.form_submit_button("Send", type="primary")
    if sent:
        if text.strip():
            with st.spinner("The workflow is running..."):
                start_run(text.strip(), mode)
        else:
            st.warning("Write a message first.")

    if st.session_state.get("error"):
        st.error(st.session_state.error)
    result = st.session_state.get("result")
    if not result:
        return

    events = st.session_state.get("events", [])
    st.divider()
    st.caption(f"Mode: {result['mode']} · Steps: {result['steps']} · Run: {result['runId']}")
    show_text(ticket_of(events))
    show_state(result["state"], result.get("reason"))
    if result.get("error"):
        st.error(result["error"])
    if result.get("response"):
        st.write("Answer to the customer")
        show_text(result["response"])
    if result["state"] == "PENDING_HUMAN" and result.get("pending"):
        show_approval(result)
    st.subheader("Decisions")
    show_decisions(events)
    st.subheader("Trace")
    show_events(events)


# ───────────── Offline Replay ─────────────


def move(delta: int, total: int) -> None:
    st.session_state.step = min(total, max(1, st.session_state.get("step", 1) + delta))


def reset_step() -> None:
    st.session_state.step = 1


def replay_page() -> None:
    files = {
        f"{label}/{path.name}": path
        for label, folder in TRACE_FOLDERS.items()
        for path in sorted(folder.glob("*.jsonl"))
    }
    if not files:
        st.info("No trace found. Run a request in Live first.")
        return
    name = st.selectbox("Trace", list(files), on_change=reset_step)
    try:
        events = load_trace(files[name])
    except (OSError, ValueError) as exc:
        st.error(f"Cannot read this trace: {exc}")
        return

    total = len(events)
    st.session_state.step = min(st.session_state.get("step", 1), total)
    back, forward, last = st.columns(3)
    back.button("Previous", on_click=move, args=(-1, total), width="stretch")
    forward.button("Next", on_click=move, args=(1, total), type="primary", width="stretch")
    last.button("Go to the end", on_click=move, args=(total, total), width="stretch")
    step = st.session_state.step
    seen = events[:step]
    st.progress(step / total, text=f"Event {step} of {total}")

    st.caption(f"Mode: {events[0].get('decisionMode')} · Run: {events[0].get('runId')}")
    show_text(ticket_of(events))
    state = current_state(seen)
    if state in FINAL_STATES or state == "PENDING_HUMAN":
        show_state(state, None)
    else:
        st.info(f"**{state}**")
    st.write(f"Now: {describe(seen[-1])}")
    st.json(seen[-1].get("data", {}))

    if seen[-1]["type"] == "run_finished":
        response = seen[-1].get("data", {}).get("response")
        if response:
            st.write("Answer to the customer")
            show_text(response)
        else:
            st.caption("The text of the final answer is not saved in this trace.")
    st.subheader("Decisions so far")
    show_decisions(seen)
    st.subheader("Events so far")
    show_events(seen)


# ───────────── Page ─────────────

st.set_page_config(page_title="Bank advisor", page_icon="🏦", layout="centered")
st.title("Bank advisor")
st.caption("The AI proposes, the program checks, a human approves risky actions. All data is fake.")
page = st.sidebar.radio("Page", ["Live", "Offline Replay"], key="page")
if page == "Live":
    live_page()
else:
    replay_page()
