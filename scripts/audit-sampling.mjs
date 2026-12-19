// Offline only. Bundle the same TypeScript sampler used in the browser.
import { buildSync } from "esbuild";
import { readFileSync } from "node:fs";
import { strict as assert } from "node:assert";

const bundle = buildSync({
  stdin: { contents: 'export * from "./src/lib/blueprintSampler"; export * from "./src/data/curriculum"; export {blueprint} from "./src/lib/blueprint"', resolveDir: process.cwd() },
  bundle: true, write: false, format: "esm", platform: "node"
});
const { blueprint, crosswalkVersion, combinationKey, eligibleCombinations, objectives, samplingCells, selectBlueprint, taskWeight } =
  await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64"));
const source = JSON.parse(readFileSync("curriculum/crosswalk-selection.json", "utf8")).objectives;
const sum = xs => xs.reduce((a, b) => a + b, 0);
const add = (obj, k, v) => { obj[k] = (obj[k] ?? 0) + v; };
const share = obj => Object.entries(obj).sort((a, b) => b[1] - a[1]);
const median = xs => {
  xs.sort((a, b) => a - b);
  return (xs[Math.floor(xs.length / 2)] + xs[Math.floor((xs.length - 1) / 2)]) / 2;
};
const names = Object.fromEntries(objectives.map(o => [o.id, o.title]));
const expert = new Set(objectives.filter(o => o.role === "expert").map(o => o.id));
const cells = samplingCells(eligibleCombinations);
const expected = {}, tiers = {}, taskTopics = {}, disciplineTopics = {}, coverage = {}, flags = [];
const placements = {};
for (const { mass, objectives: choices } of cells) {
  const key = combinationKey(choices[0].entries[0]);
  const total = sum(choices.map(o => o.weight));
  const medical = choices.filter(o => expert.has(o.entries[0].objectiveId)).length;
  if (medical < 5) flags.push(["sparse", key, medical]);
  placements[key] = {};
  for (const { entries, weight } of choices) {
    const { objectiveId: id, discipline, baselinePriority } = entries[0];
    const p = mass * weight / total;
    placements[key][id] = p / mass;
    if (p > mass / 2) flags.push(["dominant", key, id, p / mass]);
    add(expected, id, p);
    tiers[id] = baselinePriority;
    add(disciplineTopics[discipline] ??= {}, id, p);
    const tasks = [...new Set(entries.flatMap(e => e.cognitiveTasks))];
    const z = sum(tasks.map(taskWeight));
    for (const task of tasks) {
      const q = p * taskWeight(task) / z;
      add(taskTopics[task] ??= {}, id, q);
      add(coverage[id] ??= {}, task, q);
    }
  }
}
const tierStats = {};
let previous = 0;
for (const tier of [0.5, 1, 2, 3, 0.25]) {
  const values = Object.keys(expected).filter(id => tiers[id] === tier).map(id => expected[id]);
  const mid = median(values);
  tierStats[tier] = { count: values.length, median: mid, total: sum(values) };
  if (tier !== 0.25 && mid <= previous) flags.push(["tier inversion", tier]);
  previous = mid;
}
if (tierStats[0.25].total > 0.03) flags.push(["generic", tierStats[0.25].total]);
for (const [id, p] of Object.entries(expected)) {
  if ((tiers[id] >= 2 && p < tierStats[1].median) || (tiers[id] === 0.5 && p > tierStats[1].median))
    flags.push(["tier outlier", id, p]);
  const ds = Object.entries(disciplineTopics).filter(([, v]) => v[id]);
  for (const [d, v] of ds) if (ds.length > 1 && v[id] > 0.75 * p) flags.push(["discipline", id, d, v[id] / p]);
}
for (const [task, topics] of Object.entries(taskTopics)) {
  const total = sum(Object.values(topics));
  for (const [id, v] of share(topics)) if (v > total / 10) flags.push(["task", task, id, v / total]);
}
assert.equal(cells.length, 96);
assert.equal(Object.keys(expected).length, objectives.length);
assert.equal(Object.keys(taskTopics).length, 31);
assert(Math.abs(sum(Object.values(expected)) - 1) < 1e-10);
// The matrix stores reviewed task columns before the free-text title. Zero
// means eligible but unseen in the reference sample, an empty field means absent.
const [heading, ...records] = readFileSync("docs/task-coverage.csv", "utf8").trim().split(/\r?\n/);
const columns = heading.split(",").slice(1, -2);
assert.deepEqual(columns, Object.keys(blueprint.cognitiveTasks));
const reviewed = new Set();
for (const record of records) {
  const [id, ...values] = record.split(",", columns.length + 1);
  reviewed.add(id);
  columns.forEach((task, index) => {
    const before = values[index] !== "";
    const after = Boolean(coverage[id]?.[task]);
    if (before !== after) flags.push([after ? "added task" : "missing task", id, task]);
  });
}
for (const [id, tier] of Object.entries(tiers))
  if (tier >= 2 && !reviewed.has(id)) flags.push(["needs task review", id]);

const targets = { ...blueprint.disciplines, ...blueprint.physicianActivities, ...blueprint.careDimensions };
for (const [a, x] of Object.entries(blueprint.physicianActivities))
  for (const [c, y] of Object.entries(blueprint.careDimensions)) targets[a + "/" + c] = x * y;

function simulate(seed) {
  assert(Number.isSafeInteger(seed), "Seeds must be integers");
  let state = seed;
  const random = () => ((state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 4294967296);
  const counts = {}, topics = {}, tasks = {}, combinations = {}, taskById = {};
  for (let i = 0; i < 100000; i++) {
    const tags = selectBlueprint(eligibleCombinations, random).blueprint;
    const { discipline, physicianActivity: a, careDimension: c, cognitiveTask: task, mccObjectiveIds: [id] } = tags;
    for (const k of [discipline, a, c, a + "/" + c]) add(counts, k, 1);
    add(combinations, combinationKey(tags), 1);
    add(topics, id, 1);
    add(tasks, task, 1);
    add(taskById[id] ??= {}, task, 1);
  }
  for (const [k, target] of Object.entries(targets)) assert(Math.abs(counts[k] / 100000 - target) <= 0.01, k);
  assert.equal(Object.keys(combinations).length, cells.length);
  assert.equal(Object.keys(topics).length, objectives.length);
  assert.equal(Object.keys(tasks).length, Object.keys(taskTopics).length);
  return { seed, counts, combinations, topics, tasks, taskById };
}
// Replay the midpoint of each weighted interval through the production sampler.
function traceObjective(id) {
  assert(Object.hasOwn(expected, id), `Unknown objective: ${id}`);
  const routes = [];
  let start = 0;
  for (const { mass, objectives: choices } of cells) {
    const cellDraw = start + mass / 2;
    start += mass;
    const index = choices.findIndex(o => o.entries[0].objectiveId === id);
    if (index < 0) continue;
    const { weight, entries } = choices[index];
    const total = sum(choices.map(o => o.weight));
    const objectiveDraw = (sum(choices.slice(0, index).map(o => o.weight)) + weight / 2) / total;
    const tasks = [...new Set(entries.flatMap(e => e.cognitiveTasks))];
    const taskTotal = sum(tasks.map(taskWeight));
    const probability = mass * weight / total;
    const paths = [];
    let offset = 0;
    for (const task of tasks) {
      const taskDraw = (offset + taskWeight(task) / 2) / taskTotal;
      offset += taskWeight(task);
      const clauses = entries.filter(e => e.cognitiveTasks.includes(task));
      clauses.forEach(({ enablingObjectiveId }, i) => {
        const draws = [cellDraw, objectiveDraw, taskDraw, (i + 0.5) / clauses.length];
        let cursor = 0;
        const result = selectBlueprint(eligibleCombinations, () => draws[cursor++]);
        assert.equal(result.topicId, `mcc.${id}`);
        assert.equal(combinationKey(result.blueprint), combinationKey(entries[0]));
        assert.equal(result.blueprint.cognitiveTask, task);
        assert.equal(result.enablingObjectiveId, enablingObjectiveId);
        paths.push({ task, enablingObjectiveId, draws,
          probability: probability * taskWeight(task) / taskTotal / clauses.length });
      });
    }
    routes.push({ cell: combinationKey(entries[0]), mass, candidates: choices.length, weight,
      total, conditional: weight / total, probability, shareOfObjective: probability / expected[id], paths });
  }
  assert(Math.abs(sum(routes.flatMap(r => r.paths.map(p => p.probability))) - expected[id]) < 1e-10);
  return { id, title: names[id], priority: tiers[id], eligibleMass: sum(routes.map(r => r.mass)),
    probability: expected[id], routes };
}
if (process.argv[2] === "--trace") {
  console.log(JSON.stringify(traceObjective(process.argv[3]), null, 2));
} else {
  const seeds = process.argv.slice(2).map(Number);
  const runs = (seeds.length ? seeds : [1729]).map(simulate);
  const mappings = sum(Object.values(source).map(o => o.mappings.length));
  console.log(JSON.stringify({ crosswalkVersion, mappings, names, tiers, tierStats, expected, placements,
    coverage, taskTopics, disciplineTopics, flags, runs }, null, 2));
}
