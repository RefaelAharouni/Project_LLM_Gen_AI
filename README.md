# LLM & Gen AI - subject 6
## DIA 1 - Charles - Clarisse - Eva - Refaël - William

Context: an online bank advisor that answers customers with an AI.
The AI cannot act on its own: every action is checked before it runs,
and risky actions (blocking a card, sending a loan application) wait for a human's approval.
All data is fake.


## Principe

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

## Organisation du dépôt et responsables

| Dossier | Responsable | Contenu | Statut |
| --- | --- | --- | --- |
| `backend/src/contracts/` | Clarisse | `types.ts` : contrat commun à tous les modules | ✅ fait, à relire par l'équipe |
| `backend/src/workflow/` | Clarisse | machine à états, garde-fous, moteur, stockage des runs | ✅ fait |
| `backend/src/api/` | Clarisse | serveur Fastify et routes | ✅ fait |
| `backend/src/config.ts` | Clarisse | lecture du `.env` et des seuils | ✅ fait |
| `backend/src/tracing/` | Charles (format), Clarisse (écriture) | traces JSONL | ✅ fait, format à valider par Charles |
| `backend/src/decision/` | Refaël | schémas de décision, Strands Decider, `getDecider` | ✅ fait |
| `backend/src/llm/` | William | client Ollama / Gemini, `createLLMClient` | ⏳ à faire |
| `backend/src/skills/` | William | les 3 skills et leurs prompts, `getSkill` | ⏳ à faire |
| `backend/src/tools/` | William | outils avec données fictives et permissions, `getTool` | ⏳ à faire |
| `backend/src/baselines/` | William | `RuleBasedDecider` et `LLMBasedDecider` | ⏳ à faire |
| `backend/tests/` | Clarisse, Refaël, William (unitaires), Charles (intégration) | tests Vitest (`tests/fakes/` : faux modules) | 🟡 tests de Clarisse et de Refaël faits, autres à faire |
| `shared/thresholds.json` | Refaël | seuils de confiance, réglés avec les résultats de l'évaluation | ✅ fait |
| `shared/dataset/` | Eva | `dev.jsonl` et `test.jsonl` | ⏳ à faire |
| `eval/` | Eva | script d'évaluation, métriques, notebook, graphiques | ⏳ à faire |
| `frontend/` | Charles | application Streamlit (Live et Offline Replay) | ⏳ à faire |
| `README.md`, `.env.example`, `.gitignore` | Clarisse | configuration et documentation du projet | ✅ fait |

## Installation

Prérequis : Node.js 20 ou plus récent.

```bash
cp .env.example .env
cd backend
npm install
```

## Lancement

```bash
cd backend
npm run dev         # serveur avec rechargement automatique, http://localhost:3000
npm start           # serveur sans rechargement
npm test            # tests Vitest
npm run typecheck   # vérification TypeScript
```
