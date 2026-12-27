import argparse
import csv
import math
from pathlib import Path

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
from matplotlib.ticker import PercentFormatter

from run_experiments import MODES, RESULTS, batch_modes

COLORS = ("#50789B", "#D28B49", "#63956C")
LABELS = ("Rule-based", "LLM-based", "Typed Decider")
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
    "errors": ("Decision errors and excess tool calls", [
        ("invalid_rate", "Invalid decisions", "%"),
        ("decision_infra_error_rate", "Infra errors", "%"),
        ("excess_tool_rate", "Excess tool calls", "%")]),
    "resources": ("Resource use per measured run", [
        ("mean_tokens", "Mean tokens", ""),
        ("estimated_mean_cost", "Estimated mean cost", "")]),
}


def draw(rows, name, title, panels, folder):
    # Keep costs on a separate axis only when a price was supplied.
    if name == "resources":
        panels = [p for p in panels if any(r[p[0]] for r in rows)] or panels[:1]
    groups = [[p] for p in panels] if name == "resources" else [panels]
    fig, axes = plt.subplots(1, len(groups), figsize=(8, 3.8), squeeze=False)
    fig.suptitle(title, fontsize=14, y=.98)
    fig.subplots_adjust(top=.77, bottom=.16, left=.11, right=.97, wspace=.38)
    for ax, group in zip(axes[0], groups):
        unit = group[0][2]
        width = .64 / len(rows)
        ax.set_axisbelow(True)
        ax.grid(axis="y", color=".9", linewidth=.7)
        ax.spines[["top", "right"]].set_visible(False)
        ax.tick_params(labelsize=9, length=0, pad=6)
        ax.set_xticks(range(len(group)), [label for _, label, _ in group])
        if unit == "%":
            ax.set_ylim(0, 1.14)
            ax.yaxis.set_major_formatter(PercentFormatter(1, decimals=0))
        elif unit == "ms":
            ax.set_ylabel("Seconds")
        for i, row in enumerate(rows):
            method = MODES.index(row["mode"])
            for j, (key, _, _) in enumerate(group):
                raw = row.get(key)
                value = float(raw) if raw else None
                if value is not None and (not math.isfinite(value) or value < 0 or
                                          (unit == "%" and value > 1)):
                    raise ValueError(f"Invalid value in {key}")
                if unit == "ms" and value is not None:
                    value /= 1000
                x = j + (i - (len(rows)-1)/2) * width
                color = COLORS[method]
                ax.bar(x, value or 0, width=.9*width, color=color,
                       label=LABELS[method] if j == 0 else None)
                if value is None:
                    text = "N/A"
                elif unit == "%":
                    text = f"{value:.1%}".replace(".0%", "%")
                else:
                    text = f"{value:.4g}"
                if value == 0:
                    ax.plot(x, 0, marker="o", color=color, clip_on=False, zorder=3)
                ax.annotate(text, (x, value or 0), xytext=(0, 5),
                            textcoords="offset points", ha="center", fontsize=9)
        if unit != "%":
            ax.set_ylim(0, ax.get_ylim()[1] * 1.15)
    handles, labels = axes[0, 0].get_legend_handles_labels()
    fig.legend(handles, labels, loc="upper center", bbox_to_anchor=(.5, .92),
               ncol=len(rows), frameon=False, fontsize=10)
    fig.savefig(folder / f"{name}.png", dpi=160)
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
    if sorted(r.get("mode", "") for r in data) != sorted(batch_modes(batch)):
        parser.error("Expected one row per selected method.")
    rows = sorted(data, key=lambda r: MODES.index(r["mode"]))
    folder = batch / "figures"
    folder.mkdir(exist_ok=True)
    for name, (title, panels) in CHARTS.items():
        draw(rows, name, title, panels, folder)
    print(f"{len(CHARTS)} charts saved to {folder}")


if __name__ == "__main__":
    main()
