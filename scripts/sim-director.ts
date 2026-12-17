/** pnpm vj:bake の後、node scripts/sim-director.ts room.csv [--plan evening] */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { runnerImport } from 'vite';
import { createDirector, decide, type DirectorAudio } from '../src/director/core.ts';
import type { Plan, Recipe } from '../src/director/schema.ts';
import { createRngStream } from '../src/synth/rng.ts';

interface Loader {
  loadLibrary(input: unknown): { recipes: Recipe[]; plans: Plan[] };
}

// analyze-wav の数値 CSV 専用。列順には依存しない。テンポ列がないので秒で進める。
export function* readAudio(csv: string) {
  const [head, ...rows] = csv.trim().split(/\r?\n/);
  const keys = head.split(',');
  let prev = -1;
  for (const row of rows) {
    const fields = row.split(',');
    const value = (key: string) => fields[keys.indexOf(key)];
    const num = (key: string) => {
      const n = Number(value(key));
      if (!value(key)?.trim() || !Number.isFinite(n)) throw new Error(`CSV の ${key} 列が不正です`);
      return n;
    };
    const seconds = num('seconds');
    if (seconds < 0 || seconds <= prev) throw new Error('seconds は昇順で指定してください');
    prev = seconds;
    const mode = value('mode');
    if (
      mode !== 'OPEN' &&
      mode !== 'WARM' &&
      mode !== 'GROOVE' &&
      mode !== 'PEAK' &&
      mode !== 'INPUT_ERROR'
    )
      throw new Error('mode が不正です');
    const audio: DirectorAudio = {
      silent: !!num('silent'),
      room: {
        mode,
        energy: num('energy'),
        venueEnergy: num('venueEnergy'),
        density: num('density'),
        groove: num('groove'),
        brightness: num('brightness'),
        breakActive: !!num('breakActive'),
        breakEnded: !!num('breakEnded'),
        historySeconds: num('historySeconds'),
      },
    };
    yield { seconds, audio };
  }
  if (!rows.length) throw new Error('データ行がありません');
}

async function simulate() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { plan: { type: 'string' }, seed: { type: 'string', default: 'neon-prism-001' } },
  });
  if (positionals.length !== 1)
    throw new Error('使い方: node scripts/sim-director.ts room.csv [--plan evening] [--seed seed]');
  const dir = join(import.meta.dirname, '../src/director');
  const { module: loader } = await runnerImport<Loader>(join(dir, 'library.ts'), {
    configFile: false,
  });
  const { recipes, plans } = loader.loadLibrary(
    JSON.parse(readFileSync(join(dir, 'baked.generated.json'), 'utf8')),
  );
  const plan = plans.find((p) => p.id === values.plan);
  if (values.plan && !plan) throw new Error('不明な台本 ' + values.plan);
  const rng = createRngStream(values.seed, 'director').at;
  let state = createDirector(recipes, plan);
  console.log('seconds,minutes,phase,kind,recipe,energy,target,reason,timing');
  for (const { seconds, audio } of readAudio(readFileSync(positionals[0], 'utf8'))) {
    const { nextState, action } = decide(state, audio, seconds, rng);
    state = nextState;
    if (!action) continue;
    const [lo, hi] = recipes.find((r) => r.name === action.name)!.director.energy;
    const fields = [
      seconds,
      (seconds / 60).toFixed(2),
      state.phase,
      action.kind,
      action.name,
      ((lo + hi) / 2).toFixed(3),
      state.target.toFixed(3),
      action.reason,
      action.timing,
    ];
    console.log(
      fields
        .map((f) => (/[",\n]/.test(String(f)) ? '"' + String(f).replaceAll('"', '""') + '"' : f))
        .join(','),
    );
  }
}

if (import.meta.main) {
  simulate().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
