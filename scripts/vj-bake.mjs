/** Node 24。Vite の TS 解決だけを借り、アプリ・bridge・catalog キャッシュは使わない。 */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as v from 'valibot';
import { runnerImport } from 'vite';
import { planSchema } from '../src/director/schema.ts';
import * as gen from './vj-gen.mjs';
import * as tweak from './vj-tweak.mjs';
import { applyRecipeTweaks } from './vj-recipe.mjs';
import { recipeSchema, setlistSchema } from './vj-recipe-schema.mjs';

const root = join(import.meta.dirname, '..');

function readAll(dir, schema) {
  const path = join(root, 'recipes', dir);
  return readdirSync(path)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((file) => {
      const item = v.parse(schema, JSON.parse(readFileSync(join(path, file), 'utf8')));
      if (file !== (item.id ?? item.name) + '.json')
        throw new Error(file + ' の名前が一致しません');
      return item;
    });
}

export function bake(catalog) {
  const generate = gen.createRecipeGenerator(catalog);
  const recipes = readAll('', recipeSchema).map((recipe) => {
    const { draft, errors } = applyRecipeTweaks(recipe, generate(recipe), catalog, tweak, gen);
    if (errors.length) throw new Error(recipe.name + '\n' + errors.join('\n'));
    // 従来形式の recipe も中庸な地として選べるようにする。
    const director = recipe.director ?? { energy: [0.25, 0.65], groove: [0, 1], role: 'ground' };
    return { name: recipe.name, director, patch: draft };
  });
  const byName = new Map(recipes.map((r) => [r.name, r.director]));
  const sets = new Map(
    readAll('setlists', setlistSchema).map((s) => [
      'setlist:' + s.id,
      [...s.ground.sequence, ...s.figure.sequence].map((c) => c.recipe),
    ]),
  );
  const plans = readAll('plans', planSchema);
  for (const plan of plans) {
    for (const name of plan.fallback) {
      if (!byName.get(name)?.safe) throw new Error(plan.id + ' の退避先が不正です ' + name);
    }
    for (const phase of plan.phases) {
      phase.pool = [...new Set(phase.pool.flatMap((key) => sets.get(key) ?? [key]))];
      for (const name of phase.pool) {
        if (!byName.has(name)) throw new Error(plan.id + ' に不明な候補があります ' + name);
      }
      if (!phase.pool.some((name) => byName.get(name).role !== 'figure'))
        throw new Error(plan.id + ' に地がありません');
    }
  }
  return { recipes, plans };
}

if (import.meta.main) {
  const { module: generators } = await runnerImport(join(root, 'src/synth/generators/index.ts'), {
    configFile: false,
  });
  const data = bake(generators.allGeneratorDefinitions());
  writeFileSync(join(root, 'src/director/baked.generated.json'), JSON.stringify(data));
  console.log(
    `Auto Director 用に recipe ${data.recipes.length} 本、plan ${data.plans.length} 本を生成しました`,
  );
}
