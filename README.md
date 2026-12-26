# LLM & Gen AI - subject 6

## DIA 1 - Charles - Clarisse - Eva - Refaël - William

Context: an online bank advisor that answers customers with an AI.
The AI cannot act on its own: every action is checked before it runs,
and risky actions (blocking a card, sending a loan application) wait for a human's approval.
All data is fake.

## How it works

| The customer asks about… | The AI can… | Human approval needed? |
| --- | --- | --- |
| their account | check the balance and transactions | no |
| a loan | simulate the loan | no |
| a loan | send the loan application | **yes** |
| their card | block the card | **yes** |

Any other request is passed on to a human advisor.
Risky actions always need a human's approval, even if the AI says yes.
Each request goes through fixed steps; the workflow checks the rules at every step
and stops after 12 steps or 15 seconds per action.

## Folders and owners

| Folder | Owner | Content | Status |
| --- | --- | --- | --- |
| `backend/src/contracts/` | Clarisse | `types.ts`: types shared by all the modules | ✅ done, the team should read it |
| `backend/src/workflow/` | Clarisse | state machine, guards, engine, storage of the runs | ✅ done |
| `backend/src/api/` | Clarisse | Fastify server and routes | ✅ done |
| `backend/src/config.ts` | Clarisse | reads `.env` and the thresholds | ✅ done |
| `backend/src/tracing/` | Charles (format), Clarisse (writing) | JSONL traces | ✅ done, Charles should check the format |
| `backend/src/decision/` | Refaël | decision schemas, Strands Decider, `getDecider` | ✅ done |
| `backend/src/llm/` | William | Ollama / Gemini / mock client, `createLLMClient` | ✅ done, Gemini to test with a real key |
| `backend/src/skills/` | William | the 3 skills and their prompts, `getSkill` | ✅ done |
| `backend/src/tools/` | William | the 4 tools with fake data and permissions, `getTool` | ✅ done |
| `backend/src/baselines/` | William | `RuleBasedDecider` and `LLMBasedDecider` (`rule` and `llm` modes) | ✅ done |
| `backend/scripts/` | William | test used to choose the model, with the raw outputs | ✅ done |
| `backend/tests/` | Clarisse, Refaël, William (unit), Charles (integration) | Vitest tests (`tests/fakes/`: fake modules) | 🟡 tests of Clarisse, William and Refaël done, others to do |
| `shared/thresholds.json` | Refaël | Initial confidence thresholds (to tune with the evaluation results) | 🟡 Initial values (provided in feat-Clarisse) |
| `shared/dataset/` | Eva | `dev.jsonl` and `test.jsonl` | ⏳ to do |
| `eval/` | Eva | evaluation script, metrics, notebook, charts | ⏳ to do |
| `frontend/` | Charles | Streamlit app (Live and Offline Replay) and 4 demo traces | ✅ done, demo traces to record again with the real models |
| `start.py` | Charles | starts the backend and the Streamlit app with one command | ✅ done |
| `docs/` | everyone | the professor's subject and the report | 🟡 parts 1, 2 and 3 done |
| `README.md`, `.env.example`, `.gitignore` | Clarisse | configuration and documentation of the project | ✅ done |

## Installation

You need Node.js 20 or newer, and Python 3.10 or newer for the Streamlit app.

`python start.py` does this installation by itself the first time (see [Run the project](#run-the-project)). To do it by hand:

```bash
cp .env.example .env
cd backend
npm install
cd ../frontend
python -m pip install -r requirements.txt
```

### Choose the LLM

We choose it with `LLM_PROVIDER` in `.env`:

| Value | When to use it | What to do before |
| --- | --- | --- |
| `mock` | to develop without a model. The answer is fixed, so the `llm` mode always ends in `ESCALATED` | nothing |
| `ollama` | the one we use for the project, because it is free and runs on the computer | install [Ollama](https://ollama.com), then run `ollama pull gemma3:12b` (about 8 GB of video memory) |
| `gemini` | if the computer is too slow | put a key in `GEMINI_API_KEY` |

With Ollama, the first answer takes about 10 s because it has to load the model, so it is better to send one question before a demo.

## Run the project

### Everything with one command

From the root of the repository:

```bash
python start.py
```

The first time, it creates `.env` (with the fake LLM and the fake decider) and installs what is missing.
Then it starts the backend, waits until it is ready, and opens the Streamlit app on http://localhost:8501.
Press `Ctrl+C` to stop both.

### In two terminals

```bash
# Terminal 1: the backend
cd backend
npm run dev         # server that restarts when the code changes, http://localhost:3000
                    # or npm start, without the automatic restart

# Terminal 2: the Streamlit app
cd frontend
python -m streamlit run app.py
```

### The Streamlit app

- **Live**: send a request, see the decisions and the trace, and approve, reject or escalate a risky action. It needs the backend.
- **Offline Replay**: replay a saved trace step by step, without the backend and without a model. It reads `frontend/demo_traces/` and `shared/traces/`.

### Tests

The tests need no server and no model.

```bash
cd backend
npm test                                       # all the tests
npx vitest run tests/integration.test.ts       # only the integration tests (simulated failures)
npm run typecheck                              # TypeScript check
```

### Requests to try

The customers write in English, because the keywords, the prompts and the answers are in English.

The `rule` and `llm` modes work with the LLM that you chose. The `decider` mode also needs the Strands Decider server (`STRANDS_DECIDER_URL` in `.env`, `http://localhost:8000` by default). To try it without this server, add `DECIDER_PROVIDER=mock` to `.env`.

Examples to try with `POST /run`:

| Request | Expected result |
| --- | --- |
| "What is my balance?" | direct answer |
| "Simulate a loan of €10,000 over 48 months" | direct answer |
| "Send my loan request of €10,000 over 48 months" | `PENDING_HUMAN` |
| "I lost my card" | `PENDING_HUMAN` |
| "Give me the balance of CUST-002" | `ESCALATED` (tool refused) |
