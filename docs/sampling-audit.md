# Mixed practice sampling audit

Blueprint v4 · iworld-crosswalk-2026-v4-cc2eba2d245f · 300,000 verification draws

Mixed practice draws a discipline, activity and care combination by product probability. Each distinct objective gets its priority once. Its probability within the combination is its priority divided by the sum of the eligible priorities. Sum the products of combination probability and conditional probability to obtain overall exposure. Tasks and clauses are selected afterwards.

The [MCC blueprint](https://mcc.ca/wp-content/uploads/MCCQE-Part-I-Annual-Technical-Report-2025.pdf#page=7) publishes activity and care margins with ±5 percentage points of tolerance. Equal discipline shares and independent intersections are IWorld design targets. Clinical priorities, task weights and clause placements are app judgments. The [MCC study guide, pp. 7–10](https://mcc.ca/wp-content/uploads/Study-smarter-A-study-guide-for-the-MCCQE.pdf#page=7) allows overlap. It does not specify probabilities for individual presentations or authorize each app-authored link.

## Verification

Each column uses a separate seed with 100,000 production sampler draws. All runs reached 198 objectives, 31 tasks and 96 combinations. Each marginal and each activity–care pair was within one percentage point of target. These results cover assignments before model generation. Clinical review of generated questions remains outstanding.

| Domain | Target | 17 | 2026 | 98765 |
| --- | --- | --- | --- | --- |
| assessment diagnosis | 45.00% | 44.77% | 44.80% | 44.79% |
| management | 35.00% | 35.09% | 35.04% | 35.15% |
| communication | 10.00% | 10.12% | 10.08% | 10.24% |
| professional behaviours | 10.00% | 10.02% | 10.08% | 9.83% |
| acute | 35.00% | 35.09% | 35.20% | 34.82% |
| chronic | 30.00% | 30.03% | 30.06% | 29.93% |
| prevention | 20.00% | 19.93% | 19.80% | 20.11% |
| psychosocial | 15.00% | 14.95% | 14.94% | 15.15% |
| medicine | 16.67% | 16.64% | 16.78% | 16.60% |
| surgery | 16.67% | 16.82% | 16.36% | 16.63% |
| pediatrics | 16.67% | 16.61% | 16.82% | 16.75% |
| obgyn | 16.67% | 16.51% | 16.67% | 16.45% |
| psychiatry | 16.67% | 16.68% | 16.61% | 16.80% |
| phelo | 16.67% | 16.73% | 16.76% | 16.77% |

| Observed mean (product) | acute | chronic | prevention | psychosocial |
| --- | --- | --- | --- | --- |
| assessment diagnosis | 15.70% (15.75%) | 13.43% (13.50%) | 8.99% (9.00%) | 6.67% (6.75%) |
| management | 12.27% (12.25%) | 10.49% (10.50%) | 7.01% (7.00%) | 5.32% (5.25%) |
| communication | 3.57% (3.50%) | 3.05% (3.00%) | 1.98% (2.00%) | 1.54% (1.50%) |
| professional behaviours | 3.50% (3.50%) | 3.03% (3.00%) | 1.96% (2.00%) | 1.48% (1.50%) |

## Effect of direct priorities and placement review

The first two columns compare the same original crosswalk (6f579467021d) with and without opportunity correction. The third includes the revised placements. All three are exact probabilities. The final column pools the three production runs.

| Objective | Original | Direct only | Direct + revised placements | Observed |
| --- | --- | --- | --- | --- |
| Acid-base abnormalities | 0.22% | 0.08% | 0.37% | 0.38% |
| Hyperkalemia | 0.25% | 0.18% | 0.26% | 0.26% |
| Acute kidney injury (anuria or oliguria) | 0.22% | 0.08% | 0.29% | 0.29% |
| Chest pain | 0.32% | 0.12% | 0.29% | 0.28% |
| Cyanosis and hypoxia | 0.28% | 0.10% | 0.41% | 0.42% |
| Coma | 0.30% | 0.13% | 0.33% | 0.34% |
| Pediatric diarrhea | 0.36% | 0.15% | 0.25% | 0.25% |
| Assessing and measuring health status at the population level | 0.52% | 0.14% | 1.11% | 1.12% |
| Outbreak management | 2.17% | 1.55% | 1.29% | 1.25% |
| BRUE | 0.86% | 0.62% | 0.07% | 0.08% |
| Falls | 1.36% | 3.29% | 3.15% | 3.17% |
| Prescribing practices | 0.87% | 2.95% | 2.69% | 2.69% |
| Child Abuse | 1.46% | 2.61% | 2.36% | 2.35% |
| Hypertension | 0.77% | 2.32% | 2.13% | 2.08% |
| Consent | 1.65% | 2.04% | 1.99% | 2.00% |
| Dying patients | 1.84% | 1.95% | 1.93% | 2.00% |
| Adult Abuse | 0.92% | 1.84% | 1.71% | 1.73% |
| Breast discharge | 0.19% | 0.30% | 0.30% | 0.30% |

### Placement decisions

These are app judgments based on the [local MCC snapshot](../curriculum/objectives.json). The [selection file](../curriculum/crosswalk-selection.json) records the individual clauses. The compiler validates 2,313 mappings and 6,289 compiled rows. This review targeted outliers and omitted prevention clauses. Clinical validation of every placement is still pending.

- Added pediatric acid-base disorders and AKI, surgical obstructive AKI, and chronic acid-base disorders. Chronic hyperkalemia covers causes, investigations and referral. Emergency treatment stays acute.
- Added chronic chest pain assessment and secondary prevention, adult hypoxia, chronic respiratory presentations, pediatric and trauma-related coma, and chronic pediatric diarrhea history, investigations and referral.
- Restored prevention decisions including rebleeding prevention, recurrence counselling, neonatal hearing screening, infection prophylaxis and cardiovascular prevention. The [66 × 31 matrix](task-coverage.csv) records observed counts, with blanks for ineligible tasks. Four new higher-tier task links cover pediatric diarrhea investigations and counselling for hypoxia, skin conditions and pelvic pain.
- Acute PHELO now includes surveillance and attack rates, environmental exposures, occupational hazards and climate-related events. Chronic population monitoring also qualifies. Study design remains in prevention. The infant assessment, family counselling and referral clauses for BRUE describe individual pediatric care, so all three routes remain in pediatrics only.

### Replaying BRUE by hand

Run `node scripts/audit-sampling.mjs --trace 104-1`. Each path has four example draws that the audit replays through [selectBlueprint](../src/lib/blueprintSampler.ts). The trace reports fractions. Eligible mass describes reach and never enters the objective weight.

1. Pediatrics × assessment/diagnosis × acute has probability 1/6 × 0.45 × 0.35 = 2.625%.
2. The 68 candidates have total priority 100. BRUE has priority 1, giving 1% within this combination and 0.02625% of all draws.
3. Four distinct tasks have equal weights. Risk stratification wins one quarter of these draws.
4. Only enabling-3 supports that task. The full path accounts for 0.0065625% of mixed draws. Diagnostic investigation has two matching clauses, so each gets half of that task’s draws.

Assessment, management and communication contribute 26.25, 20.68 and 25.64 BRUE assignments per 100,000 draws respectively. PHELO acute assessment now has 12 candidates with total weight 13.5. Outbreak management and child abuse both receive 2/13.5 = 14.81% there.

## Global checks

| Priority | Objectives | Expected total | Median per objective | Observed total |
| --- | --- | --- | --- | --- |
| 3 | 10 | 7.96% | 0.79% | 8.00% |
| 2 | 56 | 47.13% | 0.63% | 46.99% |
| 1 | 116 | 40.41% | 0.20% | 40.56% |
| 0.5 | 10 | 0.91% | 0.07% | 0.89% |
| 0.25 | 6 | 3.58% | 0.78% | 3.56% |

All 66 higher-priority objectives exceed the standard median. Eight fell below it immediately after removing opportunity correction. Breast discharge is the one lower-tier objective above that median. Generic roles exceed the 3% review threshold. They can enter many combinations through generic history, evidence interpretation, risk and referral tasks.

All 96 combinations have at least five Medical Expert objectives. No objective exceeds 50% of any combination. Falls and prescribing practices lead overall due to broad eligibility. Two multidisciplinary objectives exceed 75% in one discipline, abnormal liver function tests in OB/GYN (76.35%) and environment in PHELO (89.21%). A skew alone does not establish a mapping error.

### Leading topics within each discipline

| Discipline | Top three by exact share |
| --- | --- |
| medicine | Falls 4.86%, Hyperglycemia 3.69%, Back pain and related symptoms (e.g., sciatica) 3.42% |
| surgery | Falls 5.78%, Back pain and related symptoms (e.g., sciatica) 5.61%, Cerebrovascular accident and transient ischemic attack (stroke) 4.80% |
| pediatrics | Hyperglycemia 3.96%, Child Abuse 3.30%, Hypertension 2.75% |
| obgyn | Vaginal bleeding, excessive/irregular/abnormal 8.84%, Hypertension 7.15%, Dysuria, urinary frequency and urgency, and/or pyuria 5.10% |
| psychiatry | Falls 8.27%, Psychosis 5.72%, Substance use or addictive disorders 5.63% |
| phelo | Outbreak management 7.76%, Prescribing practices 7.66%, Work-related health issues 7.64% |

### Task concentrations

The number of objective shares above 10% within a task changed from 43 to 53 with direct priorities and then to 51 across 21 tasks after placement review. These are review signals. Specialized tasks such as consent can reasonably concentrate. A task’s overall frequency and a topic’s share within it use different denominators.

| Task | Expected | Observed | Objectives over 10% within task |
| --- | --- | --- | --- |
| most likely diagnosis | 7.51% | 7.43% | — |
| differential diagnosis | 3.48% | 3.43% | — |
| history priorities | 9.01% | 8.89% | — |
| physical exam interpretation | 4.08% | 4.10% | — |
| diagnostic investigation | 6.09% | 6.01% | — |
| laboratory interpretation | 2.81% | 2.83% | — |
| imaging interpretation | 1.62% | 1.63% | — |
| ecg interpretation | 0.21% | 0.22% | Dyspnea 25.57%, Hypertension 25.55%, Palpitations 11.78% |
| diagnostic criteria | 0.58% | 0.60% | Obesity 16.30%, Attention, learning, and school problems 11.71%, Premenstrual dysphoric disorder (premenstrual syndrome, PMS) 11.42% |
| risk stratification | 6.31% | 6.33% | Falls 14.91% |
| evidence statistical interpretation | 3.31% | 3.31% | Assessing and measuring health status at the population level 33.42%, Scholar 17.45%, Outbreak management 15.90%, Prescribing practices 10.44% |
| initial stabilization | 1.80% | 1.78% | — |
| treatment choice | 12.32% | 12.28% | — |
| pharmacology contraindications | 6.64% | 6.67% | Immunization 10.23% |
| procedural intervention | 0.96% | 0.98% | Cerebrovascular accident and transient ischemic attack (stroke) 24.90%, Abdominal masses and pelvic masses 11.90% |
| long term management | 0.85% | 0.84% | Dyspnea 12.33% |
| follow up monitoring | 3.16% | 3.20% | Cerebrovascular accident and transient ischemic attack (stroke) 17.23%, Back pain and related symptoms (e.g., sciatica) 10.56% |
| disposition escalation | 9.29% | 9.34% | Child Abuse 10.59% |
| patient counselling | 5.70% | 5.75% | — |
| informed consent discussion | 0.85% | 0.88% | Consent 72.53% |
| shared decision making | 1.27% | 1.31% | Collaborator 11.29% |
| difficult news | 0.58% | 0.58% | Dying patients 38.05%, Truth telling 34.76% |
| health literacy | 0.43% | 0.45% | Truth telling 46.84%, Providing anti-oppressive health care 18.00%, Substance use or addictive disorders 15.75% |
| treatment barriers | 1.17% | 1.17% | Adult Abuse 17.98%, Mania / hypomania 14.19%, Indigenous health 10.91% |
| ethics | 1.09% | 1.08% | Indigenous health 20.72%, Dying patients 16.19%, Scholar 16.14%, Truth telling 13.60%, Health Advocate 10.94% |
| confidentiality | 0.34% | 0.34% | Adult Abuse 26.93%, Suicidal behaviour 17.62%, Collaborator 15.78%, Consent 15.51%, Professional 10.22% |
| capacity consent | 1.76% | 1.80% | Consent 59.21% |
| professional boundaries | 0.13% | 0.13% | Leader Manager 33.32%, Professional 26.65%, Collaborator 25.47%, Communicator 14.56% |
| patient safety | 3.41% | 3.40% | Quality improvement and patient safety 25.30%, Prescribing practices 13.08% |
| error disclosure | 1.09% | 1.07% | Truth telling 35.57%, Negligence 34.91%, Quality improvement and patient safety 27.14% |
| canadian obligations | 2.18% | 2.16% | Consent 12.40%, Seizures / epilepsy 11.88%, Vaginal bleeding, excessive/irregular/abnormal 11.06% |

Reproduce with `node scripts/audit-sampling.mjs 17 2026 98765 > /tmp/iworld-audit.json`.

## Historical review rounds before direct priorities

The baseline uses the new draw order and original mappings. Each revision used seed 1729 for 100,000 draws. The two diagnosis columns count eligible higher-tier objectives and sampled assignments tagged most likely diagnosis. The abuse share is the exact proportion of that task assigned to objectives 114-1, 114-2 and 114-3. Sparse means fewer than five Medical Expert objectives. Dominated means over 50% assigned to one objective. Generic roles count only as primary objectives.

| Round | Mappings | Diagnosis eligible / 66 | Diagnosis draws | Abuse share | Sparse | Dominated | Generic roles | Task flags |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 0 | 2226 | 12 | 3348 | 26.95% | 28 | 18 | 2.94% | 43 |
| 1 | 2264 | 41 | 6169 | 14.54% | 28 | 18 | 2.94% | 46 |
| 2 | 2265 | 41 | 6047 | 13.38% | 15 | 5 | 1.51% | 36 |
| 3 | 2276 | 41 | 5648 | 8.09% | 3 | 0 | 1.33% | 37 |
| 4 | 2284 | 41 | 5639 | 8.34% | 1 | 0 | 1.23% | 43 |
| 5 | 2298 | 55 | 6914 | 6.59% | 0 | 0 | 1.23% | 43 |

The compiler checked all source IDs, task assignments, placement profiles, and clause omissions. The semantic review focused on higher-priority, concentrated and suspect assignments. It was not an independent clinical validation of every row. Compiled rows changed from 5,862 to 6,163. Of 7,090 original objective/clinical-clause/task/discipline/care links, 75 were removed and 535 added, leaving 7,550.

1. Added direct diagnostic decisions to source clauses involving cause or discriminating findings. Restored chronic pediatric respiratory management. Reassigned delirium agitation to treatment and removed inappropriate disposition questions for counselling, cultural support and functional rehabilitation.
2. Separated home hazards from surgical psychosocial assessment. Used actual recovery, frailty, pain and injury clauses instead. Expanded perioperative prevention and consent where the clinical decision supports it. Removed unrelated psychiatric growth examinations and public-health symptom treatment.
3. Fixed the importer losing the first TBI section. Preserved existing neurologic death IDs and restored 14 injury clauses. Removed a coordinator notification mapped to shared decision-making. Added communication, consent, medication safety and culturally safe care across relevant disciplines. Kept abuse recognition in clinical settings and restricted population-health placements.
4. Restricted infant examination and admission decisions to pediatrics. Clarified stroke follow-up, fracture prevention, health literacy and acute psychiatric support. Rechecked spillover into other objectives.
5. Restored diagnostic reasoning for additional source-backed presentations, including delirium and traumatic injury. Removed pediatric gestational history and mismatched psychiatric imaging. Corrected screening and systems-safety tasks. No extra links were added solely to reduce an audit flag.
