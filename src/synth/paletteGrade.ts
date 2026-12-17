/**
 * Palette → 最終カラーグレーディング。
 *
 * `VisualPatch.palette` は長いあいだ「生成・補間・表示・編集はされるのに、
 * 描画では誰も読まない」値だった。色は各 material Generator の自前パラメータ
 * だけで決まっていたので、recipe が `palette.lightness=22` / `saturation=30`
 * （暗く沈んだ夜）と書いても、`sodium` は真っ黄色のまま出ていた。
 *
 * ここでは palette を、合成済みの出力 1 色にかける**最後の 1 段**に変換する。
 * シェーダ側は assemble.ts が main() の末尾（`* uFade` の直前）に出す
 * {@link PALETTE_GRADE_GLSL}。Generator やリアクションの中身には一切触れない。
 *
 * ## 写像（palette → グレーディング）
 *
 * 中立点は **saturation 50 / lightness 50 / 色相に効かないモード**
 * （complementary / triadic / rainbow）。ここでは画をほぼそのまま通す
 * （浮動小数の丸め 1ulp 程度。8bit に落とすと実質同一）。
 * 50/50 を中立にしたのは、vj-gen の lightness が 50±20 を中心に振っていて、
 * vocab も「明るい 78 / 暗い 18 / 派手 70 / 墨 8」と 50 を挟んで両側に意味を
 * 置いているから。
 *
 * - **saturation**（彩度ゲイン。輝度は保ったまま色差だけを伸縮）
 *   - 0..50: `0.08 + 0.92·(s/50)^1.5` → 30 で約 0.51、16 で約 0.25、6 で約 0.12。
 *     recipe の 6〜30 は「はっきりくすむ」。0 でも 0.08 残す（mono とは別物）。
 *   - 50..100: `1 + 0.45·(s−50)/50` → 70 で 1.18、100 で 1.45。上げすぎると
 *     material の原色がクリップして潰れるので控えめ。
 * - **lightness**（トーン。輝度にだけ掛けて RGB は同じ倍率で伸縮 = 色相は
 *   変えない。アルファ = 被覆には触らない）
 *   - 0..50（暗く）: t = (50−l)/50、k = 2.2·t として輝度を `y / (1 + k·y)` に
 *     圧縮する（ハイライトから沈め、暗部は傾き 1 でほぼそのまま）。22 で白 →
 *     約 0.45、中間グレー 0.5 → 約 0.31。一律ゲインやガンマ > 1 にしないのは、
 *     もともと暗い Look（墨・ink 系）をさらに潰して見えなくするため。
 *     **0 でも白は約 0.31 残り、暗部はほぼ元のまま** =「画が消えない」。
 *   - 50..100（明るく）: u = (l−50)/50 として、ガンマ `1 − 0.3·u` で中間調を
 *     持ち上げ、さらに黒側を `0.25·u` だけ被覆の内側で白へ寄せる（リフト）。
 *     白は白のまま = 白飛びさせない。
 * - **mode**
 *   - `mono`: 色差の 90% を捨て、代わりに hueOffset の色で輝度に比例して染める
 *     （単色相 = モノクロ + 色味）。染める強さは saturation から
 *     `0.45·min(s/50, 1.4)`（6 ならほぼ墨、48 ならはっきり単色）。
 *   - `analogous`: 色差ベクトルの向きを hueOffset の方向へ 40% 引き寄せる
 *     （大きさは保つ）。色相が狭い範囲にまとまる。真反対の色はほぼ動かない。
 *   - `complementary` / `triadic` / `rainbow`: 色相はいじらない（中立）。
 *     素材の色関係そのものがこれらのモードの意味に近く、無理に作ると汚れる。
 * - **hueOffset**: **絶対的な色相**として読む（vocab が 青=212 / 赤=355 /
 *   緑=130 / 黄=50 と絶対値で書いているため）。画を回転させる量ではなく、
 *   mono の染め色 / analogous の寄せ先としてだけ使う。mono / analogous 以外では
 *   効かない。
 *
 * ## レンダラ hue との関係
 *
 * Renderer の hue サイクル（と Look パネルの固定 hue）は、Generator の `hue`
 * という名前のパラメータに足し込まれている（semanticSynth.ts の drawDeck）。
 * ここでは hueOffset を回転として使わないので、その上に**二重に回ることは無い**。
 * ただし mono では色差をほぼ捨てるので hue サイクルの効き目もほぼ消え、
 * analogous では 40% 弱まる。
 *
 * ## 補間
 *
 * uniform は全部「0 = 何もしない」になるように持つ（{@link PaletteGrading}）。
 * こうしておくと、uniform を設定し忘れた経路でも画は素通しになり、黒く
 * 消えない。トランジション中は palette ではなく**この構造体を線形補間**する
 * ({@link lerpGrading})。palette.mode は離散値で補間の途中で切り替わるが、
 * グレーディング側では mono の度合いや寄せの強さが連続に変わるので、
 * モードが変わるクロスフェードでも画が跳ねない。
 */
import type { PaletteSpec } from './types';

export type Vec3 = readonly [number, number, number];

/** 全フィールド 0 で恒等変換になる、シェーダに渡す形のグレーディング。 */
export interface PaletteGrading {
  /** 彩度ゲイン − 1。 */
  sat: number;
  /** 色差を捨てる割合 (0..1)。 */
  mono: number;
  /** 輝度 1 あたりに足す色差ベクトル（RGB）。mono の染め色。 */
  tint: Vec3;
  /** 色差の向きを {@link dir} へ寄せる割合 (0..1)。 */
  pull: number;
  /** analogous の寄せ先 = hueOffset の色差方向（RGB、長さ 1）。pull が 0 なら効かない。 */
  dir: Vec3;
  /**
   * log2(ガンマ指数)。明るくする側だけで使う（負の値）。プリマルチプライドを
   * 外した**輝度**にだけ掛け、RGB は同じ倍率で伸縮する（チャンネルごとに
   * 掛けると黄色が橙に転ぶなど色相がずれるため）。最大チャンネルが被覆を
   * 超えない所で止める。
   */
  gamma: number;
  /** 輝度のハイライト圧縮 `y / (1 + compress·y)`。暗くする側。 */
  compress: number;
  /** 被覆の内側で白へ寄せる量。 */
  lift: number;
}

export const NEUTRAL_SATURATION = 50;
export const NEUTRAL_LIGHTNESS = 50;

/** グレーディングが恒等になる palette。ハーネスやテストの既定値に使う。 */
export const NEUTRAL_PALETTE: PaletteSpec = {
  mode: 'triadic',
  hueOffset: 0,
  saturation: NEUTRAL_SATURATION,
  lightness: NEUTRAL_LIGHTNESS,
};

export const IDENTITY_GRADING: PaletteGrading = {
  sat: 0,
  mono: 0,
  tint: [0, 0, 0],
  pull: 0,
  dir: [0, 0, 0],
  gamma: 0,
  compress: 0,
  lift: 0,
};

/** saturation 0 でも残す彩度ゲイン。 */
const SAT_FLOOR = 0.08;
/** saturation 100 での彩度ゲイン。 */
const SAT_MAX = 1.45;
/** mono で残す色差の割合（0.1 = 10%）。 */
const MONO_CHROMA_KEEP = 0.1;
/** mono の染め色の強さの係数と、saturation/50 の上限。 */
const MONO_TINT = 0.45;
const MONO_TINT_CAP = 1.4;
/** analogous で色差の向きを hueOffset へ寄せる割合。 */
const ANALOGOUS_PULL = 0.4;
/**
 * lightness 0 でのハイライト圧縮。白は 1 / (1 + DARK_COMPRESS) まで沈む。
 * 有限なので黒にはならない（画が消えない）。
 */
const DARK_COMPRESS = 2.2;
/** lightness 100 でのガンマ指数 = 1 − BRIGHT_GAMMA。 */
const BRIGHT_GAMMA = 0.3;
/** lightness 100 でのリフト量。 */
const BRIGHT_LIFT = 0.25;

/** Rec.709 の輝度係数。シェーダ側と同じ値を使う。 */
export const LUMA: Vec3 = [0.2126, 0.7152, 0.0722];

function clamp01(x: number): number {
  return x < 0 ? 0 : x > 1 ? 1 : x;
}

/** 範囲外・NaN を 0..100 に収める（手書きの tweak も通るので）。 */
function pct(x: number, fallback: number): number {
  if (!Number.isFinite(x)) return fallback;
  return x < 0 ? 0 : x > 100 ? 100 : x;
}

/** saturation (0..100) → 彩度ゲイン。50 で 1。 */
export function saturationGain(saturation: number): number {
  const s = pct(saturation, NEUTRAL_SATURATION);
  if (s <= NEUTRAL_SATURATION) {
    return SAT_FLOOR + (1 - SAT_FLOOR) * Math.pow(s / NEUTRAL_SATURATION, 1.5);
  }
  return 1 + (SAT_MAX - 1) * ((s - NEUTRAL_SATURATION) / (100 - NEUTRAL_SATURATION));
}

export interface LightnessTone {
  /** 輝度のハイライト圧縮係数（暗くする側）。 */
  compress: number;
  /** 輝度のガンマ指数（明るくする側で < 1）。 */
  gammaExp: number;
  /** 被覆の内側で白へ寄せる量（明るくする側）。 */
  lift: number;
}

/** lightness (0..100) → トーン。50 で { 0, 1, 0 } = 恒等。 */
export function lightnessTone(lightness: number): LightnessTone {
  const l = pct(lightness, NEUTRAL_LIGHTNESS);
  if (l <= NEUTRAL_LIGHTNESS) {
    const t = (NEUTRAL_LIGHTNESS - l) / NEUTRAL_LIGHTNESS;
    return { compress: DARK_COMPRESS * t, gammaExp: 1, lift: 0 };
  }
  const u = (l - NEUTRAL_LIGHTNESS) / (100 - NEUTRAL_LIGHTNESS);
  return { compress: 0, gammaExp: 1 - BRIGHT_GAMMA * u, lift: BRIGHT_LIFT * u };
}

/** 色相 (度) の純色 (HSV の S=V=1) を RGB で。 */
export function hueToRgb(hueDeg: number): Vec3 {
  const h = ((((Number.isFinite(hueDeg) ? hueDeg : 0) % 360) + 360) % 360) / 60;
  const f = (n: number) => clamp01(Math.abs(((h + n) % 6) - 3) - 1);
  return [f(0), f(4), f(2)];
}

/** 色相の色差方向（RGB から輝度を引いたもの）を長さ 1 にして返す。 */
export function hueDirection(hueDeg: number): Vec3 {
  const [r, g, b] = hueToRgb(hueDeg);
  const y = r * LUMA[0] + g * LUMA[1] + b * LUMA[2];
  const c: Vec3 = [r - y, g - y, b - y];
  const len = Math.hypot(c[0], c[1], c[2]);
  return [c[0] / len, c[1] / len, c[2] / len];
}

/** palette → グレーディング。純関数。 */
export function paletteGrading(palette: PaletteSpec): PaletteGrading {
  const tone = lightnessTone(palette.lightness);
  const s = pct(palette.saturation, NEUTRAL_SATURATION);
  const base: PaletteGrading = {
    ...IDENTITY_GRADING,
    sat: saturationGain(s) - 1,
    gamma: Math.log2(tone.gammaExp),
    compress: tone.compress,
    lift: tone.lift,
  };
  if (palette.mode === 'mono') {
    const dir = hueDirection(palette.hueOffset);
    const k = MONO_TINT * Math.min(s / NEUTRAL_SATURATION, MONO_TINT_CAP);
    return {
      ...base,
      mono: 1 - MONO_CHROMA_KEEP,
      tint: [dir[0] * k, dir[1] * k, dir[2] * k],
    };
  }
  if (palette.mode === 'analogous') {
    return { ...base, pull: ANALOGOUS_PULL, dir: hueDirection(palette.hueOffset) };
  }
  return base;
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function lerp3(a: Vec3, b: Vec3, t: number): Vec3 {
  return [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)];
}

/** グレーディング同士の線形補間。t は 0..1 にクランプする。 */
export function lerpGrading(a: PaletteGrading, b: PaletteGrading, t: number): PaletteGrading {
  const k = clamp01(t);
  return {
    sat: lerp(a.sat, b.sat, k),
    mono: lerp(a.mono, b.mono, k),
    tint: lerp3(a.tint, b.tint, k),
    pull: lerp(a.pull, b.pull, k),
    // pull が 0 の側の dir は意味を持たないので、向こう側の向きをそのまま使う。
    dir: a.pull === 0 ? b.dir : b.pull === 0 ? a.dir : lerp3(a.dir, b.dir, k),
    gamma: lerp(a.gamma, b.gamma, k),
    compress: lerp(a.compress, b.compress, k),
    lift: lerp(a.lift, b.lift, k),
  };
}

/** uniform 名。assemble.ts の GLSL と semanticSynth / gpuHarness が共有する。 */
export const GRADE_UNIFORMS = {
  sat: 'uGradeSat',
  mono: 'uGradeMono',
  tint: 'uGradeTint',
  pull: 'uGradePull',
  dir: 'uGradeDir',
  gamma: 'uGradeGamma',
  compress: 'uGradeCompress',
  lift: 'uGradeLift',
} as const;

export type GradeUniform =
  | { name: string; kind: '1f'; value: number }
  | { name: string; kind: '3f'; value: [number, number, number] };

/** グレーディング → uniform 値の並び（設定順は不問）。 */
export function gradingUniforms(g: PaletteGrading): GradeUniform[] {
  const U = GRADE_UNIFORMS;
  return [
    { name: U.sat, kind: '1f', value: g.sat },
    { name: U.mono, kind: '1f', value: g.mono },
    { name: U.tint, kind: '3f', value: [g.tint[0], g.tint[1], g.tint[2]] },
    { name: U.pull, kind: '1f', value: g.pull },
    { name: U.dir, kind: '3f', value: [g.dir[0], g.dir[1], g.dir[2]] },
    { name: U.gamma, kind: '1f', value: g.gamma },
    { name: U.compress, kind: '1f', value: g.compress },
    { name: U.lift, kind: '1f', value: g.lift },
  ];
}

/**
 * CPU 版のグレーディング（プリマルチプライド RGBA, 0..1）。
 * {@link PALETTE_GRADE_GLSL} と同じ式で、テストで写像の効き方を確かめるのに使う。
 */
export function gradeColor(
  rgba: readonly [number, number, number, number],
  g: PaletteGrading,
): [number, number, number, number] {
  const [r0, g0, b0, a] = rgba;
  const y = r0 * LUMA[0] + g0 * LUMA[1] + b0 * LUMA[2];
  const k = (1 + g.sat) * (1 - g.mono);
  let c: [number, number, number] = [(r0 - y) * k, (g0 - y) * k, (b0 - y) * k];
  const m = Math.hypot(c[0], c[1], c[2]);
  if (g.pull !== 0) {
    const p: [number, number, number] = [
      lerp(c[0], g.dir[0] * m, g.pull),
      lerp(c[1], g.dir[1] * m, g.pull),
      lerp(c[2], g.dir[2] * m, g.pull),
    ];
    // 向きだけ寄せて、大きさ（彩度）は元に戻す。
    const k2 = m / Math.max(Math.hypot(p[0], p[1], p[2]), 1e-4);
    c = [p[0] * k2, p[1] * k2, p[2] * k2];
  }
  let rgb = [0, 1, 2].map((i) => Math.max(y + c[i]! + g.tint[i]! * y, 0));
  if ((g.gamma !== 0 || g.compress !== 0) && a > 0) {
    const yl = (rgb[0]! * LUMA[0] + rgb[1]! * LUMA[1] + rgb[2]! * LUMA[2]) / a;
    if (yl > 1e-5) {
      const maxc = Math.max(rgb[0]!, rgb[1]!, rgb[2]!, 1e-4);
      const k3 =
        Math.min(Math.pow(yl, Math.pow(2, g.gamma) - 1), Math.max(1, a / maxc)) /
        (1 + g.compress * yl);
      rgb = rgb.map((v) => v * k3);
    }
  }
  rgb = rgb.map((v) => v + Math.max(a - v, 0) * g.lift);
  return [rgb[0]!, rgb[1]!, rgb[2]!, a];
}

/**
 * シェーダ側。assemble.ts が uniform 宣言と一緒に出し、main() の最後で
 * `col = paletteGrade(col);` と呼ぶ。式は {@link gradeColor} と同じ。
 *
 * アルファ（被覆）には触らない。被覆率の測定値も OBS の透過もそのまま。
 */
export const PALETTE_GRADE_GLSL = `// --- palette grading (synth/paletteGrade.ts) — all-zero uniforms = identity ---
uniform float ${GRADE_UNIFORMS.sat}, ${GRADE_UNIFORMS.mono}, ${GRADE_UNIFORMS.pull};
uniform float ${GRADE_UNIFORMS.gamma}, ${GRADE_UNIFORMS.compress}, ${GRADE_UNIFORMS.lift};
uniform vec3 ${GRADE_UNIFORMS.tint}, ${GRADE_UNIFORMS.dir};
vec4 paletteGrade(vec4 col) {
  const vec3 W = vec3(${LUMA.map((x) => x.toFixed(4)).join(', ')});
  float y = dot(col.rgb, W);
  vec3 c = (col.rgb - y) * ((1.0 + ${GRADE_UNIFORMS.sat}) * (1.0 - ${GRADE_UNIFORMS.mono}));
  if (${GRADE_UNIFORMS.pull} != 0.0) {
    float m = length(c);
    vec3 p = mix(c, ${GRADE_UNIFORMS.dir} * m, ${GRADE_UNIFORMS.pull});
    c = p * (m / max(length(p), 1e-4));
  }
  vec3 rgb = max(y + c + ${GRADE_UNIFORMS.tint} * y, 0.0);
  if ((${GRADE_UNIFORMS.gamma} != 0.0 || ${GRADE_UNIFORMS.compress} != 0.0) && col.a > 0.0) {
    float yl = dot(rgb, W) / col.a;
    if (yl > 1e-5) {
      float maxc = max(max(rgb.r, rgb.g), max(rgb.b, 1e-4));
      rgb *= min(pow(yl, exp2(${GRADE_UNIFORMS.gamma}) - 1.0), max(1.0, col.a / maxc))
        / (1.0 + ${GRADE_UNIFORMS.compress} * yl);
    }
  }
  rgb += max(col.a - rgb, 0.0) * ${GRADE_UNIFORMS.lift};
  return vec4(rgb, col.a);
}`;
