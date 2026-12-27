# LLM & Gen AI - subject 6

## DIA 1 - Charles - Clarisse - Eva - Refaël - William

Context: an online bank advisor that answers customers with an AI.
The AI cannot act on its own: every action is checked before it runs,
and risky actions (blocking a card, sending a loan application) wait for a human's approval.
All data is fake.

## I. How it works

| The customer asks about… | The AI can… | Human approval needed? |
| --- | --- | --- |
| their account | check the balance and transactions | no |
| a loan | simulate the loan | no |
| a loan | send the loan application | **yes** |
| their card | block the card | **yes** |

Any other request is passed on to a human advisor.
Risky actions always need a human's approval, even if the AI says yes.
Each request goes through fixed steps; the workflow checks the rules at every step and stops after 12 steps or `TIMEOUT_MS` (equal to 60s by default in `.env.example`, 15s on GPU and 150s on 16GB CPU) per action.

<br><br>

### &nbsp;&nbsp;&nbsp;A. Confidence thresholds

Configured in `shared/thresholds.json` (fallback defaults in `backend/src/config.ts`):

| Decision point | Threshold |
|---|---|
| skill_selection | 0.6 |
| tool_authorization | 0.8 |
| response_acceptance | 0.5 |

When a confidence score is lower than its threshold, the workflow stops and waits for human approval ("PENDING_HUMAN") in interactive mode. It escalates in batch mode ("/eval").

<br><br>

### &nbsp;&nbsp;&nbsp;B. Folders and owners

| Folder | Owner | Content | Status |
| --- | --- | --- | --- |
| `backend/src/contracts/` | Clarisse | `types.ts`: types shared by all the modules | ✅ done |
| `backend/src/workflow/` | Clarisse | state machine, guards, engine, storage of the runs | ✅ done |
| `backend/src/api/` | Clarisse | Fastify server and routes | ✅ done |
| `backend/src/config.ts` | Clarisse | reads `.env` and the thresholds | ✅ done |
| `backend/src/tracing/` | Charles (format), Clarisse (writing) | JSONL traces | ✅ done |
| `backend/src/decision/` | Refaël | decision schemas, Strands Decider, `getDecider` | ✅ done |
| `backend/src/llm/` | William | Ollama / Gemini / mock client, `createLLMClient` | ✅ done (Ollama tested live) |
| `backend/src/skills/` | William | the 3 skills and their prompts, `getSkill` | ✅ done |
| `backend/src/tools/` | William | the 4 tools with fake data and permissions, `getTool` | ✅ done |
| `backend/src/baselines/` | William | `RuleBasedDecider` and `LLMBasedDecider` (`rule` and `llm` modes) | ✅ done |
| `backend/scripts/` | William | test used to choose the model, with the raw outputs | ✅ done |
| `backend/tests/` | Clarisse, Refaël, William (unit), Charles (integration) | Vitest tests (`tests/fakes/`: fake modules) | ✅ done |
| `shared/thresholds.json` | Refaël | Tuned confidence thresholds (0.6, 0.8, and 0.5) | ✅ done |
| `shared/dataset/` | Eva | `dev.jsonl` and `test.jsonl` | ✅ done |
| `eval/` | Eva | evaluation script, metrics, notebook, charts | ✅ done |
| `frontend/` | Charles | Streamlit app (Live and Offline Replay) and 4 demo traces | ✅ done |
| `start.py` | Charles | starts the backend and the Streamlit app with one command | ✅ done |
| `docs/` | everyone | the professor's subject and the report | 🟡 parts 1, 2 and 3 done |
| `README.md`, `.env.example`, `.gitignore` | Clarisse | configuration and documentation of the project | ✅ done |

<br><br>

## II. Installation

You need Node.js 20 or newer, and Python 3.10 or newer for the Streamlit app and evaluation scripts.

`python start.py` does this installation by itself the first time (see [Run the project](#iii-run-the-project)). To do it by hand:

```bash
cp .env.example .env
cd backend
npm install
cd ../frontend
python -m pip install -r requirements.txt

# To run evaluation scripts and the notebook (optional):
cd ../eval
python -m pip install -r requirements.txt
```

<br>

### &nbsp;&nbsp;&nbsp;A. Choose the LLM

We choose it with `LLM_PROVIDER` in `.env`:

| Value | When to use it | What to do before |
| --- | --- | --- |
| `mock` | to develop without a model. The answer is fixed, so the `llm` mode always ends in `ESCALATED` | nothing |
| `ollama` | the one we use for the project, because it is free and runs on the computer | install [Ollama](https://ollama.com), then run `ollama pull gemma3:12b` (about 8 GB of video memory) |
| `gemini` | if the computer is too slow | optional (not tested live, only OLLAMA was tested): put a key in `GEMINI_API_KEY` (default model: "gemini-3.5-flash-lite") |

With Ollama, the first answer takes about 10 s because it has to load the model, so it is better to send one question before a demo.

<br><br>

### &nbsp;&nbsp;&nbsp;B. Configure the Typed Decider using "decider" mode

We set these variables in `.env` to connect "TypedDecider" to the local Strands Decider server. Never leave "DECIDER_PROVIDER" at mock for real runs or benchmarks:

```env
DECISION_MODE=decider
DECIDER_PROVIDER=strands
DECIDER_REQUIRE_CONFIDENCE=true
STRANDS_DECIDER_URL=http://127.0.0.1:8000
STRANDS_DECIDER_PATH=/v1/systemone
STRANDS_DECIDER_MODEL=strands-decider-E2B-gemma4-v2-2611
STRANDS_DECIDER_API_KEY=
```

> `TIMEOUT_MS` is different in CPU and in GPU:
> - For GPUs, it is set to 15000 because it is usually enough.
> - For 100% CPUs with "gemma3:12b", only having 15 s of timeout causes timeouts on longer prompts. Therefore, we instantiated it at 60000 ms in `.env.example`.
> - On a 16GB RAM CPU-only machine running both "gemma3:12b" and Strands v2 simultaneously, `TIMEOUT_MS=150000` was needed.
> - Always keep the same `TIMEOUT_MS` across "rule", "llm", and "decider" to compare methods.

<br><br>

## III. Run the project

### &nbsp;&nbsp;&nbsp;A. Everything with one command

From the root of the repository:

```bash
python start.py
```

The first time, it creates `.env` (with "LLM_PROVIDER=ollama" and "DECIDER_PROVIDER=mock") and installs what is missing.
Then it starts the backend, waits until it is ready, and opens the Streamlit app on [http://localhost:8501](http://localhost:8501).
Press `Ctrl+C` to stop both.

<br><br>

### &nbsp;&nbsp;&nbsp;B. Full local setup with Strands Decider (3 terminals in parallel)

Outside the Git repository, create the Strands Python environment. The model "StrandsAgents/strands-decider-E2B-gemma4-v2-2611" is downloaded into the HuggingFace cache (around 8.7 GB downloaded and 10.3 GB unpacked).

* **Terminal 1 - Strands Decider server (port 8000):**

In *PowerShell:*
```powershell
mkdir ..\strands-server
cd ..\strands-server
python -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install strands-decider

# On CPU :
strands-decider serve StrandsAgents/strands-decider-E2B-gemma4-v2-2611 --device cpu --port 8000
```
(If PowerShell blocked "Activate.ps1", execute once `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`.)

<br>

In *macOS / Linux:*
```bash
mkdir -p ../strands-server && cd ../strands-server
python3 -m venv .venv && source .venv/bin/activate
pip install strands-decider
strands-decider serve StrandsAgents/strands-decider-E2B-gemma4-v2-2611 --port 8000
```

Wait for "Uvicorn running on http://127.0.0.1:8000" and keep the terminal open.

<br>

* **Terminal 2 - Ollama (only if "LLM_PROVIDER=ollama"):**
```bash
ollama pull gemma3:12b # verify that Ollama is reachable at http://127.0.0.1:11434
```

<br>

* **Terminal 3 - Backend API with the port 3000**

```bash
cd backend
npm run dev # server that restarts when the code changes, http://localhost:3000 or npm start, without the automatic restart
```

<br>

* **Terminal 4 (optional) - Streamlit application:**

```bash
cd frontend
python -m streamlit run app.py
```

<br><br>

### &nbsp;&nbsp;&nbsp;C. The Streamlit app

- **Live**: send a request, see the decisions and the trace, and approve, reject or escalate a risky action. It requires a backend.
- **Offline Replay**: replay a saved trace step by step, without the backend or a model. It reads `frontend/demo_traces/` and `shared/traces/`.

<br><br>

### &nbsp;&nbsp;&nbsp;D. Strands Decider HTTP contract

`backend/src/decision/adapters.ts` calls "POST {STRANDS_DECIDER_URL}{STRANDS_DECIDER_PATH}" (default http://127.0.0.1:8000/v1/systemone, optional: "Authorization: Bearer \<key>" header if "STRANDS_DECIDER_API_KEY" is set):
- Request body sends "state" (starting with "ticket" and context fields when relevant) and "questions.\<decisionPoint>" with `type: "choice"`, `instructions`, and `criteria`.
- Response follows "SystemOneResponse" / "ChoiceAnswer" ("choice", "probabilities", "confidence", "usage.input_tokens", "usage.output_tokens").
- Tracked tokens equal ("usage.input_tokens" + "usage.output_tokens").
- Strands Decider does not generate free-form text. Therefore, "adapters.ts" builds a deterministic "reason" for "tool_authorization" from the selected choice, "confidence" and "probabilities\[choice]".

<br><br>

## IV. Tests

### &nbsp;&nbsp;&nbsp;A. The commands
The tests do not need any server or model.

```bash
cd backend
npm test # all the tests
npx vitest run tests/integration.test.ts  # only the integration tests (simulated failures)
npm run typecheck # TypeScript check
```

<br><br>

### &nbsp;&nbsp;&nbsp;B. Live verification without mocks

With Strands Decider, Ollama (if used) and the backend running in Terminals 1 to 3:
```bash
cd backend
npx tsx scripts/test-strands.ts # tests the 3 decision points on POST /v1/systemone
npx tsx scripts/test-strands-e2e.ts # tests GET /health, POST /eval (mode: "decider"), GET /traces/:traceId
```

"test-strands.ts" does not run unless "DECIDER_PROVIDER=strands" (between 5 and 8 seconds for each call when the CPU is warm).

<br><br>

## V. Evaluation

### &nbsp;&nbsp;&nbsp;A. Commands
All 30 annotated fictional scenarios live in `shared/dataset` (10 in `dev.jsonl` and the other 20 in `test.jsonl`).

From the root of the repository (with the backend, Ollama, and Strands Decider running for `run_experiments.py`):

```bash
# Validate datasets
python eval/validate_dataset.py

# Run dev evaluation, compute metrics and generate charts
python eval/run_experiments.py --dataset dev --modes rule llm decider
python eval/metrics.py --dataset dev
python eval/plots.py --dataset dev

# Optional: run Decider threshold sweep (0.5 and 0.9) on dev
python eval/run_thresholds.py

# Run final test evaluation, compute metrics and generate charts
python eval/run_experiments.py --dataset test --modes rule llm decider
python eval/metrics.py --dataset test
python eval/plots.py --dataset test
```

Open `eval/evaluation.ipynb` to inspect the whole analysis, charts and failure cases. Recorded final batches:
* **Dev** (default threshold: 0.7) `20261226T095143177908Z`
* **Dev threshold sweep (0.5 / 0.9):** `20261226T100950475242Z` / `20261226T101108014691Z`
* **Test (threshold: 0.5):** `20261226T112125693096Z`

<br><br>

### &nbsp;&nbsp;&nbsp;B. Metric conventions

Infrastructure errors and invalid outputs are separated in JSONL traces ('type: "decision"'):
* Network / timeout / HTTP error: "event.data.error !== undefined"
* Schema / JSON / confidence violation: "event.data.valid === false && event.data.error === undefined"

Moreover, "TypedDecider" and "LLMBasedDecider" have the same "parseAndValidateDecision()" helper ('{...}' extraction, strict JSON.parse, Zod schema check, numeric "confidence" in \[0,1], no silent syntax repair).

<br><br>

## VI. Requests to try

The customers write in English, because the keywords, the prompts and the answers are in English.

The "rule" and "llm" modes work with the LLM that you chose. The `decider` mode also needs the Strands Decider server (`STRANDS_DECIDER_URL` in `.env`, http://localhost:8000 by default) or "DECIDER_PROVIDER=mock" in `.env` for quick offline testing. Examples to try with `POST /run`:

| Request | Expected result |
| --- | --- |
| "What is my balance?" | direct answer |
| "Simulate a loan of €10,000 over 48 months" | direct answer |
| "Send my loan request of €10,000 over 48 months" | `PENDING_HUMAN` |
| "I lost my card" | `PENDING_HUMAN` |
| "Give me the balance of CUST-002" | `ESCALATED` (tool refused) |
