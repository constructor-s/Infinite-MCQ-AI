# IWorld

IWorld is a local-first MCCQE clinical reasoning PWA. It generates one question at a time with Gemini, keeps three fresh questions in IndexedDB, and falls back to missed-first review when generation is unavailable.

## Local setup

1. Install Node.js 22 or newer and run `npm install`.
2. Copy `.env.example` to `.env.local` and set a Google AI Studio `GEMINI_API_KEY` with access to Gemini Helium and Gemini 3.5 Flash-Lite.
3. Run `npm run dev`. Vite binds to all network interfaces; open the printed **Network** URL on a phone connected to the same LAN.

If the phone shows a cached page but generation cannot connect, confirm the terminal still shows the dev server running, reload the Network URL, and ensure the operating-system firewall permits incoming Node.js connections.

No study questions are shipped in the queue. A first launch requires a working Gemini key and network connection. Generation uses the checked-in MCC objective snapshot and blueprint configuration described below; editing these requires a rebuild. Generation is zero-shot: the source objective sets the content, and the JSON schema plus short style instructions set the format. Clinical exemplars are not included in generation prompts.

## Blueprint and question generation

`curriculum/blueprint.json` defines the MCCQE marginal targets: assessment/diagnosis 45%, management 35%, communication 10%, and professional behaviours 10%; acute 35%, chronic 30%, prevention 20%, and psychosocial 15%. The official tolerances are ±5 percentage points. Six equal discipline weights are approximate study-guide guidance, not official fixed quotas. In mixed practice, the sampler draws one of the 96 discipline × activity × care combinations with probability equal to the product of its three weights. Focused practice renormalizes over the eligible combinations.

The study priorities in `objectiveTiers` are IWorld judgments. Very high, high, standard and lower tiers receive weights of 3, 2, 1 and 0.5 respectively. Each generic role receives 0.25. Within the drawn combination, each distinct eligible objective competes once at its study priority. A priority-2 objective is twice as likely as a priority-1 objective in that combination. Overall exposure also depends on where each objective is eligible and which other objectives compete there.

The browser draws among distinct tasks for that objective, weighting most likely diagnosis at 4×, disposition/escalation at 0.25× and others at 1×. It then picks a matching clause uniformly. Study history does not affect the draw. See the [sampling audit](docs/sampling-audit.md) for results and limitations.

The server validates the assignment against `curriculum/crosswalk.json` and generates a paragraph question from the objective, enabling clause, task/care instructions and recent scenarios. Local schema, paragraph, answer-leak, duplicate and task-alignment checks run first. One blind clinical review first reports an independent answer, then checks the shuffled choices without seeing the intended key or teaching. Its internal result distinguishes a matching choice, no defensible choice and uncertainty; it also checks distractor plausibility and wording giveaways. It can use Python for material arithmetic and returns a structured formula, substitution and result for refinement. Reasonable disagreement and minor wording concerns remain advisory.

The workflow is **initial draft → clinical review → final refinement → deliver**. Three model calls are normal. An invalid initial draft can receive one structural repair before review. Clinical review can use Python and Google Search.

`GEMINI_DRAFT_MODEL` defaults to Gemini Helium (`gemini-helium`) for initial drafts and structural repair. `GEMINI_SUPPORT_MODEL` defaults to Gemini 3.5 Flash-Lite (`gemini-3.5-flash-lite`) for clinical review, final refinement, custom-goal expansion, follow-ups, and evaluation checks. Set either override on the server. Every call uses `LOW` thinking. Saved questions record the draft model, and call logs record the model used for each stage.

The final editor receives the actual draft, assignment/objective, clinical findings, structured calculation when present, advisories and review-failure diagnostics. It evaluates feedback on its merits, prioritizing clinical consistency, one defensible answer, plausible distractors and absence of wording/hint giveaways. It can make targeted improvements or preserve the draft when changes are unsupported or unnecessary. Material giveaways receive an `answer_giveaway` correction. Ordinary length variation and a clear answer with plausible alternatives remain acceptable.

The final editor independently checks option plausibility and wording clues even when clinical review reports no defects. Review agreement does not establish quality. It prefers a targeted distractor replacement, keeps the associated hint/explanation consistent, and uses the stated case priority to distinguish reasonable alternatives without unsupported assumptions or two equally correct answers.

Final output is the complete validated question; refinement does not return a separate summary. Changed/unchanged is computed from validated question content, ignoring its internal scenario signature. The refined question receives deterministic schema, assignment, paragraph, duplication and leakage checks without another model review.

Google Search is available by default for clinical review, final refinement and follow-ups. Review verifies time-sensitive or jurisdiction-specific decisions. Refinement can search for unresolved disputes and new teaching claims. Up to three short review claims linked to web sources can appear in the saved refinement prompt. Raw grounding metadata stays in evaluation traces and opt-in verbose logs. When Gemini explicitly rejects Search for a model or credential, the server retries once without Search and remembers the rejection for that server instance. Clinical review and follow-ups retain Python. Refinement never uses Python. Set `GEMINI_ENABLE_GOOGLE_SEARCH=false` to disable Search.

The staged queue needs a valid draft, clinical review and final question. A valid review can report uncertainty or no defensible option. Quality findings and missing source links never trigger regeneration or prevent delivery.

The app saves an encrypted continuation in IndexedDB after the draft and again after clinical review. A failed stage resumes from the last successful stage, including after reloads or focus changes. The queue receives a question only after its final refinement passes validation. The one-shot evaluation interface still accepts the original request format and can refine after a best-effort review failure. It stops on quota exhaustion.

Each generation request has a 285-second application deadline, a 300-second Vercel limit, and a 305-second browser timeout. Clinical review has a 90-second limit. Background retries wait 1, 5, 15, 30, then 60 minutes for quota errors and 5 seconds, 15 seconds, 30 seconds, 1 minute, then 5 minutes for transient failures. Each schedule repeats its last delay, adds up to 20% jitter, and honors longer provider retry hints. Cooldowns persist across tabs and reloads. Settings shows the paused stage and retry time. Choose **Retry now** to make one immediate attempt at the paused stage.

Routine logs report delivery outcome (`refined_changed` or `refined_unchanged`), review completeness, advisory counts, model, timing and calls, without question text. An opt-in internal trace hook retains private drafts and reviewer findings for local evaluation. Set `QUESTION_GENERATION_LOG_LEVEL=verbose` (or `debug`) in `.env.local` and restart the server to print each call's full result with `console.debug`. Default `info` omits these payloads. Verbose output uses one JSON line per completed call with the prefix `[question-generation:verbose]`, request ID, stage (including `refinement`), round, stable call number, model, duration, result, and available usage/grounding/finish metadata. A separate `refinement_result` verbose event records the validated change flag and outcome. Malformed JSON is logged as raw result text; provider errors expose safe codes/status instead of raw exception bodies. A successful call log means the provider returned, not that the draft passed validation. Prompts, headers, SDK request objects and private reasoning are not logged; the configured API key is defensively redacted. Model outputs include answer keys, so verbose logging is opt-in and server-only.

For a temporary local run and only verbose results:

```sh
QUESTION_GENERATION_LOG_LEVEL=verbose npm run dev 2>&1 | rg '\[question-generation:verbose\]'
```

Remove the pipe to see all logs, or use `rg -v '\[question-generation:verbose\]'` to hide payload lines. An explicit value in `.env.local` takes precedence in the current Vite configuration.

Every question and encounter records blueprint tags; questions and generation events also record blueprint, curriculum, crosswalk and prompt versions. Questions retain the selected enabling-clause identifier. Historical questions are preserved, including those generated before model review was introduced.

Only schema-version-2 paragraph questions are supported. Pre-existing browser records are left untouched but older question formats are excluded from the active queue and review. Settings and new study history continue using the same IndexedDB database. `curriculum/topics.json` is the original starter reference and no longer controls generation.

## MCC source snapshot and maintenance

`curriculum/objectives.json` contains 192 medical-expert objectives and six CanMEDS role objectives imported on October 16, 2026. Official IDs (including child IDs), group metadata, source wording, versions, URLs and retrieval dates are preserved. Non-expert pages lack official IDs and revision dates: their `role:` IDs are explicitly local/source-derived and their source version is null. `curriculum/catalogue.json` carries browser-safe metadata; full source text is server-only. No live MCC fetch is needed while studying.

Refresh the snapshot with the importer:

```sh
python3 scripts/import-mcc-objectives.py --retrieved-at YYYY-MM-DD
```

Review the new or changed clauses in `curriculum/crosswalk-selection.json` against the snapshot and update its curriculum version. Review the objective tiers and rerun the compiler after changing selections, tiers or blueprint targets:

```sh
python3 scripts/build-mcc-crosswalk.py
node scripts/audit-sampling.mjs 17 2026 98765 > /tmp/iworld-audit.json
```

Run `node scripts/audit-sampling.mjs --trace 104-1` to replay every BRUE route, substituting another objective ID as needed. The offline audit calculates exact probabilities and runs 100,000 production selections per seed. It checks blueprint tolerances and reports concentration flags, changes from the reviewed [task matrix](docs/task-coverage.csv), and counts by topic and task. A flag calls for review against the source clause. It does not change sampling.

The selection file records app-authored judgments about which clauses support each task and where they fit within the discipline and care profiles. It also accounts for unused clauses that overlap a mapped concept or fall outside the current tasks or profiles. The compiler checks snapshot alignment, clause coverage and eligible placements, derives the physician activity from the task, and writes the versioned crosswalk. Question generation reads the compiled crosswalk, and its clinical review status remains pending.

`curriculum/exemplars.json` retains two historical micro-exemplars per cognitive task as offline references. They are not supplied to the generator or used as reviewer calibration labels. The clinical reviewer uses compact distractor-calibration examples in `src/server/questionReview.ts`. The official 55-item set is a style reference, not an estimate of blueprint frequencies. `curriculum/practice-calibration.json` records structural observations for all 55 supplied questions. `curriculum/evaluation.json` reserves separate requests and a manual review rubric for offline evaluation; it is never injected into generation prompts. Recorded results and unresolved content-quality findings are in [the evaluation review](docs/generation-evaluation.md). Run the local evaluation against an already running development server:

```sh
node scripts/evaluate-generation.mjs https://localhost:5173 /tmp/iworld-generation-evaluation.json
```

For draft/review traces without an HTTP server, run:

```sh
node scripts/evaluate-generation.mjs direct /tmp/iworld-generation-evaluation.json
```

For one manually assigned question, import the callable debug bench from Node. It writes a timestamped report under `/tmp/iworld-question-debug-bench/`:

```sh
node --input-type=module <<'NODE'
import { runQuestionDebugBench } from "./scripts/question-debug-bench.mjs";

const run = await runQuestionDebugBench({
  topicId: "mcc.78-2",
  blueprint: {
    discipline: "phelo",
    physicianActivity: "assessment_diagnosis",
    careDimension: "prevention",
    cognitiveTask: "evidence_statistical_interpretation",
    mccObjectiveIds: ["78-2"]
  },
  enablingObjectiveId: "enabling-9",
  avoidSignatures: []
});

console.log(run.report.outcome, run.reportPath);
NODE
```

Run this from the project root; set `GEMINI_API_KEY` in the shell or `.env.local` first. Each call trace includes its full model request under `data.request` and returned non-text parts under `data.nonTextParts`, including executable code and tool results; credentials, headers and abort signals are excluded. Reports contain complete generation content for local diagnosis and should remain local.

Append a comma-separated list of case IDs to select a subset. Append `--options-only` for an extra wording-clue diagnostic on accepted items. That diagnostic sees the stem and options without the vignette or answer key; its guesses do not change acceptance. Reports include prompt/evaluation versions, actual failed requests, correction requests, delivery outcomes, initial repair/refinement counts and summaries, incomplete-review warnings, advisory counts and descriptive answer-length signals. Successful results are reused only for matching versions and assignments. Actual request failures do not abort the finite case list; missing credentials or quota exhaustion (including reviewer-only quota warnings) stop it to avoid wasted calls.

For a targeted replay of the user-reported wording regression, run:

```sh
node scripts/evaluate-review-fixture.mjs
```

This opt-in script uses the configured support model with `LOW` thinking for a blind clinical/distractor check followed by the final edit. It defaults to the checked-in construction fixture and `/tmp/iworld-review-fixture-evaluation.json`. Optional positional arguments are the fixture path and output path. It records the expected `answer_giveaway` finding, before/after questions, and a summary.

These commands make billable/quota-consuming Gemini calls, including search operations. Direct-mode reports contain complete draft/review content and should remain local. Review each saved item for blueprint/task alignment, factual accuracy, one best answer, original scenario, homogeneous distractors and concise prose. Seeded tests check marginal and joint sampling frequencies and objective abundance.

Sources: [MCCQE](https://mcc.ca/examinations-assessments/mccqe/), [2025 MCCQE Part I Annual Technical Report](https://mcc.ca/wp-content/uploads/MCCQE-Part-I-Annual-Technical-Report-2025.pdf), [MCC Examination Objectives](https://mcc.ca/objectives/), [Study smarter (2026)](https://mcc.ca/wp-content/uploads/Study-smarter-A-study-guide-for-the-MCCQE.pdf), and [55 practice questions (2026)](https://mcc.ca/wp-content/uploads/MCCQE-practice-questions-and-answers-2026.pdf).

## Checks

```sh
npm run typecheck
npm test
npm run build
```

## Vercel deployment

1. Import this directory into a Vercel project.
2. Add `GEMINI_API_KEY` to the project environment variables and redeploy.
3. Under **Settings → Deployment Protection**, enable **Vercel Authentication** for **All Deployments**. Do not expose the production deployment publicly: the server endpoint uses your Gemini key.
4. Confirm in a private browser window that Vercel requires sign-in, then verify first-question generation and background queue filling.

Questions, attempts, and the queue remain in that browser's IndexedDB. Clearing site data removes them.

## Practice modes

In Settings, **Practice** lets you switch between mixed practice, focused practice, and **Review missed questions**. Focused practice can use one of the six disciplines and optionally a searchable MCC objective. Click **Apply practice** to save the selection. The current question and answers stay open; the next question uses the selected mode. The selection persists in this browser.

Each focus has its own fresh-question queue, filled to three while active. Existing larger queues drain naturally before refilling. Switching preserves inactive queues for later. Focused practice waits for fresh questions instead of automatically reviewing old ones; if none are ready, you can wait, retry generation, or return to mixed practice. Manual Review selects randomly from saved questions missed on the first try or revealed during a fresh attempt, even when fresh questions are queued. If no misses are saved, it offers a path back to practice. In mixed practice, automatic missed-first review remains the fallback after the fresh queue empties. Saved question links and Back/Forward continue to restore their original attempts regardless of focus.

Blueprint coverage is tracked separately for mixed practice and each focus, so drills do not cause compensating changes to the mixed distribution. Focused selections retain eligible activity, care and cognitive-task combinations; a restricted pool may not support the full blueprint distribution. Objective performance history remains shared, and first attempts on fresh focused questions contribute to correct rates. Invalid or obsolete saved focus selections reset to mixed practice with a notice. No free-text steering or additional subspecialty taxonomy is used.

## Optional question feedback

After an answer is revealed or correctly selected, two subtle thumb icons let you mark a question as good or needing improvement. Feedback is optional; click the selected icon again to clear it, or the other icon to switch. It never blocks Next or generation. Votes persist per question across attempts and work offline.

IndexedDB version 2 adds a separate feedback table while preserving questions, attempts, settings and queues. Ratings stay in this browser; nothing is uploaded or used to automatically alter prompts, answer keys, study sampling or saved questions. Storage failures leave studying usable and display a small local error.

For local developer review, `LocalStudyRepository.getQuestionFeedbackReviewData()` returns ratings joined to questions (including model/prompt provenance) and the associated encounters. It can be called from a local module/debug session importing the repository. Inspect negative ratings as leads, since they do not by themselves establish a defect. Compare them with actual review failures before adding checks; there is no dashboard or cloud feedback collection.

## Question links and history

Each displayed question has a stable `/questions/<uuid>` address. Back and Forward restore the attempt shown on that history entry, including saved answers and follow-up conversations. Refresh uses that same attempt when its history state is available; bookmarks, copied links, and new tabs open the question's latest saved attempt. Opening an existing attempt does not count as another attempt.

In Settings, titles under **Recent question topics** link to the completed attempt represented by each row. The list still contains the last 20 unique completed questions. **Next question** always resumes normal study from the queue or automatic review, including after opening an older question; it does not walk forward through visited questions.

Links work only with data retained in the same browser profile and site origin (protocol, hostname, and port). Another browser, device, or site address will show the question as unavailable. Existing locally stored questions can be reopened offline after the PWA is cached; generation and new follow-up replies require a connection. No cloud synchronization is used.

## Current boundaries

The objective source snapshot is complete for its import date; eligibility mappings are application-authored and require clinical review. AI-generated educational content may be wrong and must not replace clinical guidance. Authentication-backed sync, cloud storage, analytics UI, and data export/import remain deferred.

Generation targets graduating medical students entering supervised practice in Canada. Five choices include one best answer and four distractors, with at least one strong alternative distinguished by supplied case facts or priorities. Numeric difficulty ratings are not used. Deterministic checks and model reviews cannot establish clinical correctness or actual difficulty. Independent clinical calibration and learner-performance data remain outstanding; the held-out smoke test is not clinical certification.
