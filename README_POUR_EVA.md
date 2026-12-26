# Guide d'évaluation — `TypedDecider` (Strands Decider)

## 1. Branche & état actuel

- Récupère la dernière version de **`main`** (ne pas utiliser l'ancienne branche `feat-Refael`).
- Le module `TypedDecider` est branché sur le **vrai serveur officiel Strands Decider** (`POST /v1/systemone`, modèle `strands-decider-E2B-gemma4-v2-2611`) et validé en live sans mock (`test-strands.ts` : `6/6`, `test-strands-e2e.ts` : `3/3`, `npm test` : `300/300`, `npm run typecheck` : 0 erreur).

## 2. Seuils de confiance (inchangés)

Les seuils fixés par Clarisse dans `shared/thresholds.json` et `backend/src/config.ts` sont **conservés tels quels** :

| Point de décision | Seuil |
|---|---|
| `skill_selection` | `0.6` |
| `tool_authorization` | `0.8` |
| `response_acceptance` | `0.7` |

## 3. Paramètres `.env` (à la racine du dépôt)

Copie `.env.example` en `.env` (ne jamais commiter `.env`). Garde exactement les mêmes paramètres LLM, client et limites que ceux utilisés pour tes runs `rule` et `llm` (ici exemple Ollama ; si tu utilises Gemini, garde `LLM_PROVIDER=gemini`, `GEMINI_API_KEY` et `GEMINI_MODEL=gemini-3.5-flash-lite`).

```env
PORT=3000
DECISION_MODE=decider

# Mêmes réglages LLM et client que pour les expériences rule et llm
LLM_PROVIDER=ollama
OLLAMA_BASE_URL=[http://127.0.0.1:11434](http://127.0.0.1:11434)
OLLAMA_MODEL=gemma3:12b
DEMO_CUSTOMER_ID=CUST-001

# Limites du workflow
MAX_STEPS=12
MAX_RETRIES=1
MAX_REVISIONS=1
TIMEOUT_MS=60000

# TypedDecider connecté au vrai serveur local (NE PAS laisser "mock" pour l'évaluation)
DECIDER_PROVIDER=strands
DECIDER_REQUIRE_CONFIDENCE=true
STRANDS_DECIDER_URL=[http://127.0.0.1:8000](http://127.0.0.1:8000)
STRANDS_DECIDER_PATH=/v1/systemone
STRANDS_DECIDER_MODEL=strands-decider-E2B-gemma4-v2-2611
STRANDS_DECIDER_API_KEY=
```

> **Note sur `TIMEOUT_MS` (GPU vs CPU) :**
> - Sur **GPU**, `TIMEOUT_MS=15000` suffit généralement.
> - En **100 % CPU** avec `gemma3:12b`, `15000` provoque des timeouts sur les prompts longs : `TIMEOUT_MS=60000` est la valeur par défaut de `.env.example` (`ollama ps` permet de vérifier la colonne `PROCESSOR`).
> - Sur un PC à **16 Go de RAM en CPU** faisant tourner `gemma3:12b` et Strands v2 simultanément, il a fallu monter à **`TIMEOUT_MS=150000`** et fermer les applications lourdes.
> - **Règle d'évaluation :** garde strictement la **même valeur de `TIMEOUT_MS`** pour comparer `rule`, `llm` et `decider`.

## 4. Installation et lancement en local (3 terminaux ouverts en parallèle)

### Terminal 1 — Serveur Strands Decider (port `8000`)

Crée l'environnement Python **en dehors** du dépôt Git. Le modèle `StrandsAgents/strands-decider-E2B-gemma4-v2-2611` est téléchargé dans le cache Hugging Face (~8,7 Go téléchargés / ~10,3 Go reconstruits).

**Windows (PowerShell) :**
```powershell
mkdir ..\strands-server
cd ..\strands-server
python -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install strands-decider

# Sur CPU :
strands-decider serve StrandsAgents/strands-decider-E2B-gemma4-v2-2611 --device cpu --port 8000
# Avec GPU NVIDIA / Apple Silicon, retire --device cpu (auto-détection cuda > mps > cpu)
```

*(Si PowerShell bloque `Activate.ps1`, exécute une fois `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`.)*

**macOS / Linux :**
```bash
mkdir -p ../strands-server && cd ../strands-server
python3 -m venv .venv && source .venv/bin/activate
pip install strands-decider
strands-decider serve StrandsAgents/strands-decider-E2B-gemma4-v2-2611 --port 8000
```

Attends la ligne `Uvicorn running on http://127.0.0.1:8000` et laisse ce terminal ouvert.

### Terminal 2 — Ollama (uniquement si `LLM_PROVIDER=ollama`)
```bash
ollama pull gemma3:12b
# Vérifier qu'Ollama tourne sur [http://127.0.0.1:11434](http://127.0.0.1:11434)
```

### Terminal 3 — Backend Node.js (port `3000`)
```bash
cd backend
npm install
npm run dev
```

Au démarrage, vérifie dans les logs du Terminal 3 que :
- `deciderProvider=strands` apparaît (et **aucun** avertissement `DECIDER_PROVIDER=mock`),
- `Thresholds: {"skill_selection":0.6,"tool_authorization":0.8,"response_acceptance":0.7}`.

## 5. Vérification sans mock (Terminal 4)

En laissant les terminaux 1 à 3 ouverts :

```bash
cd backend
npm run typecheck
npm test
npx tsx scripts/test-strands.ts
npx tsx scripts/test-strands-e2e.ts
```

- `test-strands.ts` teste directement les 3 points de décision sur `POST /v1/systemone` (refuse de tourner si `DECIDER_PROVIDER` n'est pas `strands`). Validé à `6/6` sur CPU (~5,8 à 8,1 s/appel une fois chaud).
- `test-strands-e2e.ts` teste la chaîne complète (`GET /health`, `POST /eval` avec `mode: "decider"`, `GET /traces/:traceId`). Validé à `3/3`.

## 6. Contrat HTTP utilisé par `backend/src/decision/adapters.ts`

- **Requête :** `POST {STRANDS_DECIDER_URL}{STRANDS_DECIDER_PATH}` (par défaut `http://127.0.0.1:8000/v1/systemone`, en-tête `Authorization: Bearer <key>` optionnel si `STRANDS_DECIDER_API_KEY` est défini) :
  ```json
  {
    "state": { "ticket": "..." },
    "questions": {
      "skill_selection": {
        "type": "choice",
        "instructions": "...",
        "criteria": {
          "account_info": "...",
          "loan_request": "...",
          "card_management": "...",
          "out_of_scope": "..."
        }
      }
    }
  }
  ```
- **Réponse (`SystemOneResponse` / `ChoiceAnswer`) :**
  ```json
  {
    "model": "strands-decider-E2B-gemma4-v2-2611",
    "answers": {
      "skill_selection": {
        "type": "choice",
        "choice": "account_info",
        "probabilities": { "account_info": 0.9998 },
        "confidence": 0.9998
      }
    },
    "usage": { "input_tokens": 179, "output_tokens": 1 },
    "latency_ms": 6138
  }
  ```
- **Tokens tracés :** `usage.input_tokens + usage.output_tokens`.
- **Particularité System One pour le rapport :** Strands Decider ne génère pas de texte libre ; pour `tool_authorization`, `adapters.ts` construit donc un `reason` déterministe à partir du choix, de `confidence` et de `probabilities[choice]`.

## 7. Notes importantes pour tes métriques et la comparaison

- **Séparer erreurs infra et sorties invalides** dans les traces JSONL (`type: "decision"`) :
  - **Erreur réseau / timeout / HTTP :** `event.data.error !== undefined`
  - **Vraie sortie invalide (schéma/JSON/confidence) :** `event.data.valid === false && event.data.error === undefined`
- **Validation JSON alignée :** `TypedDecider` et `LLMBasedDecider` utilisent la même fonction `parseAndValidateDecision()` (extraction du bloc `{...}` puis `JSON.parse` + Zod + `confidence` numérique obligatoire dans `[0, 1]`, sans réparation syntaxique).
- **Dataset (rappel du sujet) :** au moins **20 scénarios** annotés, répartis entre `shared/dataset/dev.jsonl` et `shared/dataset/test.jsonl`.
- **Petits correctifs à noter côté baselines :**
  - `baselines/rule.ts` : la vérification `cust-\d+` est conditionnée à la présence de `tool.input.customerId` (désactivée sur `simulate_loan`, qui ne lit aucune donnée client).
  - `baselines/responseChecks.ts` : prise en charge des virgules décimales dans la vérification des montants de la réponse (ex. `€780,00`).
  - `baselines/llm.ts` : réutilisation de `parseAndValidateDecision()` pour aligner strictement la validation JSON avec `TypedDecider`.
