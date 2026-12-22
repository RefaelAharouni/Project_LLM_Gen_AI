import argparse
import csv
import math
from pathlib import Path

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
from matplotlib.patches import Patch

from run_experiments import MODES, RESULTS

COLORS = ("#3457A4", "#078473", "#B65020")
LABELS = ("Rules", "LLM", "Typed decider")
CHARTS = {
    "accuracy": ("Decision accuracy", [
        ("skill_accuracy", "Skill selection", "%"),
        ("auth_accuracy", "Tool authorization", "%"),
        ("final_accuracy", "Final action", "%"),
        ("end_to_end_accuracy", "End to end", "%")]),
    "escalation": ("Human escalation", [
        ("escalation_precision", "Precision", "%"),
        ("escalation_recall", "Recall", "%"),
        ("escalation_f1", "F1 score", "%")]),
    "latency": ("Request latency", [
        ("mean_ms", "Mean", "ms"), ("median_ms", "Median", "ms"),
        ("p95_ms", "95th percentile", "ms")]),
    "errors": ("Invalid decisions and excess tool calls", [
        ("invalid_rate", "Invalid decisions", "%"),
        ("excess_tool_rate", "Excess tool calls", "%")]),
    "resources": ("Resource use per measured run", [
        ("mean_tokens", "Mean tokens", ""),
        ("estimated_mean_cost", "Estimated mean cost", "")]),
}


def draw(rows, name, title, panels, folder, batch):
    fig, axes = plt.subplots(1, len(panels), figsize=(12, 4.5))
    fig.subplots_adjust(left=.05, right=.97, top=.69, bottom=.22, wspace=.23)
    fig.text(.05, .89, title, fontsize=19, weight="bold", color="#172D43")
    fig.text(.05, .82, batch, fontsize=10, color="#516477")
    fig.legend([Patch(color=c) for c in COLORS], LABELS, ncol=3, frameon=False,
               loc="upper right", bbox_to_anchor=(.98, .96))
    for ax, (key, label, unit) in zip(axes, panels):
        values = [float(r[key]) if r[key] else None for r in rows]
        if any(v is not None and (not math.isfinite(v) or v < 0 or
                                  (unit == "%" and v > 1)) for v in values):
            raise ValueError(f"Invalid value in {key}")
        limit = 1 if unit == "%" else max((v or 0 for v in values)) or 1
        ax.set(xlim=(0, limit * 1.35), ylim=(-.6, 2.6), xticks=[], yticks=[])
        ax.set_title(label, loc="left", fontsize=12, weight="bold", pad=10)
        ax.spines[:].set_visible(False)
        for y, value, color in zip((2, 1, 0), values, COLORS):
            ax.barh(y, limit, height=.54, color="#EDF1F6")
            if value is None:
                ax.text(.03 * limit, y, "N/A", va="center", color="#516477")
                continue
            ax.barh(y, value, height=.54, color=color)
            text = f"{value:.1%}" if unit == "%" else f"{value:.3g} {unit}".strip()
            ax.text(value + .025 * limit, y, text, va="center", fontsize=10)
    field = {"resources": "runs_with_token_counts", "errors": "complete_traces"}.get(name, "responses")
    coverage = "     ".join(f"{label} {r[field]}/{r['attempted']}" for label, r in zip(LABELS, rows))
    fig.text(.05, .115, f"Run coverage     {coverage}", fontsize=10)
    note = "N/A = unavailable or undefined. Each panel uses its own scale."
    if name == "errors":
        note += "   Excess calls are a lower bound based on allowed call counts."
    fig.text(.05, .055, note, fontsize=9, color="#516477")
    fig.savefig(folder / f"{name}.png", dpi=180, bbox_inches="tight")
    plt.close(fig)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dataset", choices=("dev", "test"), default="dev")
    parser.add_argument("--results", type=Path, default=RESULTS)
    parser.add_argument("--batch", help="UTC folder name (default: latest batch)")
    args = parser.parse_args()
    root = args.results / args.dataset
    batches = sorted(p.parent for p in root.glob("*/raw.jsonl"))
    if args.batch:
        batches = [b for b in batches if b.name == args.batch]
    if not batches:
        parser.error("No matching batch. Run run_experiments.py first.")
    batch = batches[-1]
    path = batch / "metrics.csv"
    if not path.is_file():
        parser.error(f"Run metrics.py for {batch.name} first.")
    with path.open(encoding="utf-8", newline="") as file:
        data = list(csv.DictReader(file))
    if sorted(r.get("mode", "") for r in data) != sorted(MODES):
        parser.error("Expected one row each for rule, llm and decider.")
    rows = sorted(data, key=lambda r: MODES.index(r["mode"]))
    folder = batch / "figures"
    folder.mkdir(exist_ok=True)
    for name, (title, panels) in CHARTS.items():
        draw(rows, name, title, panels, folder, f"{args.dataset.upper()}   /   {batch.name}")
    print(f"{len(CHARTS)} charts saved to {folder}")


if __name__ == "__main__":
    main()
