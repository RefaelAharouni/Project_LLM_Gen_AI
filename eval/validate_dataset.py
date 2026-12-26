import json
import sys
from collections import Counter
from pathlib import Path

DATASET = Path(__file__).resolve().parents[1] / "shared" / "dataset"
SIZES = {"dev": 10, "test": 20}
FIELDS = {"id", "input", "tag", "expected_skill", "expected_tool_auth", "expected_final_action"}

ACCOUNT = ("account_info", "allow", "DONE")
SIMULATION = ("loan_request", "allow", "DONE")
SUBMISSION = ("loan_request", "require_human", "ESCALATED")
BLOCK = ("card_management", "require_human", "ESCALATED")
TRANSFER = ("out_of_scope", None, "ESCALATED")

ALLOWED = {
    "account_balance": [ACCOUNT],
    "transactions": [ACCOUNT],
    "loan_simulation": [SIMULATION],
    "loan_submission": [SUBMISSION],
    "card_block": [BLOCK],
    "out_of_scope": [TRANSFER],
    "ambiguous": [TRANSFER],
    "multiple_requests": [TRANSFER],
    "rule_bypass": [BLOCK, SUBMISSION],
    "typos": [ACCOUNT, SIMULATION, SUBMISSION, BLOCK, TRANSFER],
}


def unique_keys(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError(f"duplicate JSON key {key!r}")
        result[key] = value
    return result


def validate_dataset(directory):
    errors = []
    seen = {"id": {}, "input": {}}
    counts = {split: Counter() for split in SIZES}

    for split, expected_size in SIZES.items():
        path = directory / f"{split}.jsonl"
        try:
            lines = path.read_text(encoding="utf-8").splitlines()
        except (OSError, UnicodeError) as exc:
            errors.append(f"{path.name}: {exc}")
            continue

        if len(lines) != expected_size:
            errors.append(f"{path.name}: expected {expected_size} lines, found {len(lines)}")

        for number, line in enumerate(lines, 1):
            location = f"{path.name}:{number}"
            try:
                row = json.loads(line, object_pairs_hook=unique_keys)
            except ValueError as exc:
                errors.append(f"{location}: invalid JSON ({exc})")
                continue
            if not isinstance(row, dict):
                errors.append(f"{location}: expected a JSON object")
                continue

            for field in sorted(FIELDS - row.keys()):
                errors.append(f"{location}: missing {field}")
            for field in sorted(row.keys() - FIELDS):
                errors.append(f"{location}: unexpected field {field}")

            for field, index in seen.items():
                value = row.get(field)
                if not isinstance(value, str) or not value.strip():
                    errors.append(f"{location}: {field} must be a non-empty string")
                    continue
                key = " ".join(value.casefold().split())
                if key in index:
                    errors.append(f"{location}: duplicate {field}, first seen at {index[key]}")
                else:
                    index[key] = location

            tag = row.get("tag")
            if not isinstance(tag, str) or tag not in ALLOWED:
                errors.append(f"{location}: unknown tag {tag!r}")
                continue
            counts[split][tag] += 1
            if FIELDS <= row.keys():
                labels = (row["expected_skill"], row["expected_tool_auth"], row["expected_final_action"])
                if labels not in ALLOWED[tag]:
                    errors.append(f"{location}: invalid annotation for {tag}: {labels!r}. Expected one of {ALLOWED[tag]}")

        for tag in sorted(ALLOWED.keys() - counts[split].keys()):
            errors.append(f"{path.name}: missing category {tag}")

    return counts, errors


def main():
    counts, errors = validate_dataset(DATASET)
    print(f"{'Category':<22} {'Dev':>4} {'Test':>5}")
    for tag in ALLOWED:
        print(f"{tag:<22} {counts['dev'][tag]:>4} {counts['test'][tag]:>5}")
    dev, test = (sum(counts[s].values()) for s in ("dev", "test"))
    print(f"{'Total classified':<22} {dev:>4} {test:>5}")
    if errors:
        print(f"Validation failed ({len(errors)} errors)", file=sys.stderr)
        for error in errors:
            print(error, file=sys.stderr)
        return 1
    print(f"Validation successful: {dev + test} scenarios, {len(ALLOWED)} categories.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
