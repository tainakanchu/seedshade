import * as v from 'valibot';

const name = v.pipe(v.string(), v.nonEmpty());
const unit = v.pipe(v.number(), v.finite(), v.minValue(0), v.maxValue(1));
const range = v.pipe(
  v.strictTuple([unit, unit]),
  v.check(([lo, hi]) => lo <= hi, '下限が上限を超えています'),
);

export const directorSchema = v.pipe(
  v.object({
    energy: range,
    groove: range,
    role: v.picklist(['ground', 'figure', 'both']),
    weight: v.optional(v.pipe(v.number(), v.finite(), v.gtValue(0))),
    safe: v.optional(v.boolean()),
  }),
  v.check((d) => !d.safe || d.role !== 'figure', '退避先は地として使えるものに限ります'),
);

const minutes = v.pipe(v.number(), v.finite(), v.minValue(0));
const names = v.pipe(v.array(name), v.nonEmpty());
export const planSchema = v.pipe(
  v.object({
    id: name,
    title: name,
    durationMin: minutes,
    phases: v.pipe(
      v.array(
        v.object({
          title: v.optional(name),
          fromMin: minutes,
          toMin: minutes,
          pool: names,
          energyBias: v.optional(v.pipe(v.number(), v.finite(), v.minValue(-1), v.maxValue(1))),
        }),
      ),
      v.nonEmpty(),
    ),
    fallback: names,
  }),
  v.check(
    ({ phases, durationMin }) =>
      phases.every((p, i) => p.fromMin === (phases[i - 1]?.toMin ?? 0) && p.toMin > p.fromMin) &&
      phases.at(-1)?.toMin === durationMin,
    'phase は 0 分から終了まで隙間・重複なく指定してください',
  ),
);

export const entrySchema = v.object({ name, director: directorSchema, patch: v.unknown() });
export type Recipe = Pick<v.InferOutput<typeof entrySchema>, 'name' | 'director'>;
export type Plan = v.InferOutput<typeof planSchema>;
