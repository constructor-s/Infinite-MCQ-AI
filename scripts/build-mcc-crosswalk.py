#!/usr/bin/env python3
"""Validate and compile the snapshot-specific, app-authored MCC crosswalk selections."""
import hashlib
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]

# Exact child IDs: legacy group numbers must never collapse distinct presentations.
DISCIPLINES = {
    "medicine": "1 2 3-2 3-3 4 6-1 7 8 9-1 9-2 10-1 12-2 13 14 15-1 15-2 16-1 18 22-1 22-2 23 24 25 26 27 29-1 29-2 30 31-1 32 33 35 38 39 40 41 42-1 42-2 44 45 49 50-1 50-2 50-3 50-4 51 52 53 54 58-1 58-2 60 62 63 66 67-1-2-1 67-2-2 68 74 74-3 76 77 79-1 79-2 84 85 89-1 89-2 92 94 97-2 98 99-1 99-2 100 106 107-1 107-4 107-5 108 109-12 110-1 110-2 111-1 115-1 116 117 118-1 118-2 120 125 129 130 78-12 121-1 121-2 121-3 74-2 114-1 114-2 114-3 127 78-9 103 103-1 19",
    "surgery": "1 2 2-4 3-1 3-2 3-3 3-4 6-1 6-2 7 10-1 10-2 11 15-1 18 22-2 25 26 27 27-3 28 30 32 33 38 39 40 41 47-1 50-1 50-4 50-5 53 54-1 63 66 68 74-3 77 90 91 107-1 109 109-1 109-3 109-4 109-6 109-8 109-10 109-11 109-12 109-13 109-14 109-15 110-1 111-1 115-2 116 117 15-2 31-1 78-12 121-1 121-2 121-3 114-2 114-3 125 127 74-2 78-9 58-1 89-1",
    "pediatrics": "2 3-1 4 5 6-2 8 9-1 9-2 11 13 15-1 16-2 18 19 20 21 21-1 22-1 22-2 22-3 27 27-3 28 29-1 30 31-2 35 36 36-2 38 39 40 42-1 47-3 49 49-1 50-1 54 56-2 60 61 64 71-1 71-2 74 74-1 74-2 74-3 74-5 77 78-6 79-1 79-2 84 85 89-2 90 91 92 93-1 94-1 97-2 98 100 101 102 103-1 104 106 107-1 107-4 107-5 108 109-3 109-6 109-12 110-1 110-2 114-1 116 117 118-1 118-2 129 130 78-12 121-1 121-2 121-3 104-1 125 127 78-9 45 58-1 89-1",
    "obgyn": "2 9-1 9-2 10-2 17 36 36-2 38 46 47-2 52 56-1 56-2 56-3 57 73 80-1 80-2 81 82 83 94-1 110-1 112 113 114-3 118-3 15-2 74 78-12 121-1 121-2 121-3 59-1 74-2 103 125 127 78-9",
    "psychiatry": "3-3 5 21 21-1 31-1 32 33 56-3 58-2 58-3 59-1 59-2 61 67-1-2-1 69 74-5 75 86 94 94-1 98 103 103-1 105 107-1 114-1 114-2 114-3 118-2 123 124 125 128 78-12 121-1 121-2 121-3 127 78-9",
    "phelo": "25 74 74-2 78-1 78-2 78-3 78-4 78-5 78-6 78-8 78-9 78-10 78-11 78-12 78-13 114-1 114-2 114-3 121-1 121-2 121-3 121-5 125 126 127 103",
}

# Application-authored care eligibility, intentionally not a Cartesian product.
CARE = {
    "acute": "1 2 2-4 3-1 3-2 3-4 4 6-1 6-2 7 8 9-1 9-2 10-1 10-2 11 12-2 13 14 15-1 16-1 16-2 18 19 20 22-1 22-3 23 24 25 26 27 27-3 28 29-1 29-2 30 32 33 35 38 39 40 41 42-1 42-2 44 45 47-1 47-2 49 49-1 50-1 50-2 50-3 50-4 50-5 52 53 54 54-1 56-2 58-1 58-2 59-1 59-2 60 61 62 63 64 66 68 69 71-1 71-2 73 76 77 78-5 78-10 79-1 79-2 80-2 81 82 84 85 86 89-1 90 91 92 97-2 98 99-1 99-2 100 103 103-1 104 104-1 105 106 107-1 107-4 107-5 108 109 109-1 109-3 109-4 109-6 109-8 109-10 109-11 109-12 109-13 109-14 109-15 110-1 110-2 111-1 112 113 114-1 114-2 114-3 115-1 115-2 116 117 118-3 120 121-1 121-2 121-3 121-5 125 126 128 129 130 78-12 78-2 78-6 78-8 78-11",
    "chronic": "1 2 2-4 3-1 3-3 3-4 4 5 7 8 9-1 10-1 10-2 12-2 15-1 16-1 16-2 18 20 21 21-1 22-2 23 24 25 26 27 27-3 29-1 29-2 30 31-1 31-2 32 33 35 36 36-2 38 39 40 42-1 42-2 44 45 46 47-1 47-2 47-3 49 50-1 50-2 50-3 50-4 50-5 51 52 53 54 54-1 56-1 56-2 56-3 57 58-3 59-1 59-2 60 61 62 63 66 67-1-2-1 67-2-2 68 69 71-2 73 74-5 75 76 78-6 78-8 78-9 78-11 78-13 83 84 85 86 89-2 90 92 93-1 94 94-1 98 101 102 103 107-4 108 110-1 110-2 111-1 112 113 115-2 117 118-1 118-2 120 121-1 121-2 121-3 121-5 123 124 125 126 127 128 129 130 78-1 78-12 41 14 19 22-3 78-2 79-1",
    "prevention": "4 5 9-1 15-2 17 21 21-1 31-1 32 36 36-2 41 46 51 57 74 74-1 74-2 74-3 74-5 78-1 78-2 78-3 78-4 78-5 78-6 78-8 78-9 78-10 78-11 78-12 78-13 80-1 93-1 94-1 101 103 104 104-1 109 109-6 114-1 114-2 114-3 118-1 118-3 121-3 125 126 127 129 130 109-3 109-12 121-1 59-1 14 2-4 3-4 6-1 15-1 16-1 19 38 40 42-1 52 62 68 73 89-2 107-1 107-4 110-1 111-1",
    "psychosocial": "5 21 21-1 25 31-1 31-2 32 36 46 56-3 58-3 59-1 59-2 67-1-2-1 69 74-5 75 78-1 78-3 78-4 78-8 78-9 78-13 86 94 94-1 98 103 105 114-1 114-2 114-3 118-1 118-2 121-1 121-2 121-5 123 124 127 128 130 3-3 50-4 80-1 109-3 41 3-1",
}

# These tasks require particular care settings regardless of the source clause.
TASK_CARE = {"initial_stabilization": "acute", "long_term_management": "chronic"}
OMISSION_REASONS = {"overlap", "outsideScope"}


def unique_strings(values, label, *, allow_empty=False):
    if (not isinstance(values, list) or (not values and not allow_empty)
            or any(not isinstance(value, str) for value in values)
            or len(values) != len(set(values))):
        raise ValueError(f"{label}: expected a list of unique strings")
    return set(values)


def compile_entries(snapshot, config, selection):
    if selection["curriculumVersion"] != snapshot["version"]:
        raise ValueError("Crosswalk selections must be reviewed for the current curriculum snapshot")

    objectives = {obj["id"]: obj for obj in snapshot["objectives"]}
    selected = selection["objectives"]
    if set(selected) != set(objectives):
        missing = sorted(set(objectives) - set(selected))
        unknown = sorted(set(selected) - set(objectives))
        raise ValueError(f"Objective inventory mismatch: missing {missing}, unknown {unknown}")

    tasks = config["cognitiveTasks"]
    discipline_profiles = {key: set(ids.split()) for key, ids in DISCIPLINES.items()}
    care_profiles = {key: set(ids.split()) for key, ids in CARE.items()}
    grouped = {}
    covered_tasks = set()
    clause_order = {}

    for objective_id, objective in objectives.items():
        clauses = {clause["id"]: index for index, clause in enumerate(objective["enablingObjectives"])}
        clause_order[objective_id] = clauses
        groups = selected[objective_id]
        if not groups["mappings"]:
            raise ValueError(f"{objective_id}: at least one mapping is required")

        unrestricted = objective["role"] != "expert"
        mapped = set()
        assignments = set()
        for mapping in groups["mappings"]:
            clause_id = mapping["enablingObjectiveId"]
            task = mapping["cognitiveTask"]
            label = f"{objective_id}/{clause_id}/{task}"
            if clause_id not in clauses or task not in tasks:
                raise ValueError(f"{label}: unknown source clause or task")
            if (clause_id, task) in assignments:
                raise ValueError(f"{label}: duplicate clause and task")
            assignments.add((clause_id, task))

            placements = mapping["placements"]
            if not placements:
                raise ValueError(f"{label}: at least one placement is required")
            activity = tasks[task]["physicianActivity"]
            for discipline, dimensions in placements.items():
                if discipline not in config["disciplines"] or (
                    not unrestricted and objective_id not in discipline_profiles.get(discipline, set())
                ):
                    raise ValueError(f"{label}: unsupported discipline {discipline}")
                for care in unique_strings(dimensions, f"{label}/{discipline}"):
                    if care not in config["careDimensions"] or (
                        not unrestricted and objective_id not in care_profiles.get(care, set())
                    ) or (task in TASK_CARE and TASK_CARE[task] != care):
                        raise ValueError(f"{label}: unsupported care dimension {care}")
                    key = (objective_id, discipline, activity, care, clause_id)
                    grouped.setdefault(key, set()).add(task)
            mapped.add(clause_id)
            covered_tasks.add(task)

        omitted = set()
        for reason, clause_ids in groups["omitted"].items():
            if reason not in OMISSION_REASONS:
                raise ValueError(f"{objective_id}: unknown omission reason {reason}")
            ids = unique_strings(clause_ids, f"{objective_id}/{reason}", allow_empty=True)
            if omitted & ids:
                raise ValueError(f"{objective_id}: an omitted clause has more than one reason")
            omitted.update(ids)
        if mapped & omitted:
            raise ValueError(f"{objective_id}: a clause is both mapped and omitted")
        unaccounted = set(clauses) - mapped - omitted
        unknown = omitted - set(clauses)
        if unaccounted or unknown:
            raise ValueError(
                f"{objective_id}: clause inventory mismatch: missing {sorted(unaccounted)}, unknown {sorted(unknown)}"
            )

    if set(tasks) != covered_tasks:
        raise ValueError(f"Uncovered cognitive tasks: {sorted(set(tasks) - covered_tasks)}")

    objective_order = {objective_id: index for index, objective_id in enumerate(objectives)}
    discipline_order = {discipline: index for index, discipline in enumerate(config["disciplines"])}
    activity_order = {activity: index for index, activity in enumerate(config["physicianActivities"])}
    care_order = {care: index for index, care in enumerate(config["careDimensions"])}
    task_order = {task: index for index, task in enumerate(tasks)}
    def entry_order(key):
        objective_id, discipline, activity, care, clause_id = key
        return (
            objective_order[objective_id], discipline_order[discipline],
            activity_order[activity], care_order[care], clause_order[objective_id][clause_id],
        )

    entries = []
    for key in sorted(grouped, key=entry_order):
        objective_id, discipline, activity, care, clause_id = key
        entries.append({
            "objectiveId": objective_id,
            "discipline": discipline,
            "physicianActivity": activity,
            "careDimension": care,
            "cognitiveTasks": sorted(grouped[key], key=task_order.__getitem__),
            "enablingObjectiveId": clause_id,
        })
    return entries


def assign_priorities(entries, snapshot, config):
    priorities = {o["id"]: 1 if o["role"] == "expert" else 0.25 for o in snapshot["objectives"]}
    for tier, value in (("veryHigh", 3), ("high", 2), ("lower", 0.5)):
        for oid in config["objectiveTiers"][tier]:
            if priorities.get(oid) != 1:
                raise ValueError(f"Unknown, non-expert or repeated tier objective: {oid}")
            priorities[oid] = value

    for entry in entries:
        entry["baselinePriority"] = priorities[entry["objectiveId"]]


def main():
    directory = ROOT / "curriculum"
    snapshot = json.loads((directory / "objectives.json").read_text(encoding="utf-8"))
    config = json.loads((directory / "blueprint.json").read_text(encoding="utf-8"))
    selection = json.loads((directory / "crosswalk-selection.json").read_text(encoding="utf-8"))
    entries = compile_entries(snapshot, config, selection)
    assign_priorities(entries, snapshot, config)
    digest = hashlib.sha256(json.dumps(entries, sort_keys=True).encode()).hexdigest()[:12]
    data = {
        "version": f"iworld-crosswalk-2026-v4-{digest}",
        "curriculumVersion": snapshot["version"],
        "provenance": "application_authored",
        "clinicalReviewStatus": "requires_clinical_review",
        "disciplineSource": "Study smarter, 2026, pp. 7-10, with application-authored extensions",
        "notes": "Compiled from semantic selections in crosswalk-selection.json for this curriculum snapshot.",
        "entries": entries,
    }
    (directory / "crosswalk.json").write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"Materialized {len(entries)} tuples for {len(snapshot['objectives'])} objectives and {len(config['cognitiveTasks'])} tasks")


if __name__ == "__main__":
    main()
