import { blueprint, type PresetBlueprintTags, type CognitiveTask } from "./blueprint.js";
import { eligibleCombinations, type Eligibility } from "../data/curriculum.js";

export type BlueprintSelection = { topicId: string; blueprint: PresetBlueprintTags; enablingObjectiveId: string };

function pick<T>(items: T[], random: () => number): T {
  return items[Math.min(items.length - 1, Math.floor(random() * items.length))];
}

function weighted<T>(items: T[], weight: (item: T) => number, random: () => number): T {
  const weights = items.map(weight);
  let point = random() * weights.reduce((sum, value) => sum + value, 0);
  for (let i = 0; i < items.length; i += 1) {
    point -= weights[i];
    if (point < 0) return items[i];
  }
  return items[items.length - 1];
}

export function taskWeight(task: CognitiveTask) {
  return task === "most_likely_diagnosis" ? 4 : task === "disposition_escalation" ? 0.25 : 1;
}

// Each objective competes once per cell at its study priority.
export function samplingCells(combinations: Map<string, Eligibility[]>) {
  const cells = [];
  for (const entries of combinations.values()) {
    if (!entries.length) continue;
    const { discipline, physicianActivity, careDimension } = entries[0];
    const mass = blueprint.disciplines[discipline] * blueprint.physicianActivities[physicianActivity] *
      blueprint.careDimensions[careDimension];
    const byId = new Map<string, Eligibility[]>();
    for (const entry of entries) {
      const group = byId.get(entry.objectiveId);
      if (group) group.push(entry);
      else byId.set(entry.objectiveId, [entry]);
    }
    const objectives = [...byId.values()].map(entries => ({ entries, weight: entries[0].baselinePriority }));
    cells.push({ mass, objectives });
  }
  return cells;
}

const mixed = samplingCells(eligibleCombinations);

export function selectBlueprint(
  combinations: Map<string, Eligibility[]> = eligibleCombinations,
  random: () => number = Math.random
): BlueprintSelection {
  const cells = combinations === eligibleCombinations ? mixed : samplingCells(combinations);
  if (!cells.length) throw new Error("No eligible MCC blueprint combinations");
  const cell = weighted(cells, item => item.mass, random);
  const { entries } = weighted(cell.objectives, item => item.weight, random);
  const tasks = [...new Set(entries.flatMap(entry => entry.cognitiveTasks))];
  const task = weighted(tasks, taskWeight, random);
  const entry = pick(entries.filter(item => item.cognitiveTasks.includes(task)), random);
  return {
    topicId: `mcc.${entry.objectiveId}`,
    blueprint: { discipline: entry.discipline, physicianActivity: entry.physicianActivity, careDimension: entry.careDimension,
      cognitiveTask: task, mccObjectiveIds: [entry.objectiveId] },
    enablingObjectiveId: entry.enablingObjectiveId
  };
}
