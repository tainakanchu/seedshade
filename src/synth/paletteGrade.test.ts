import { describe, expect, it } from 'vitest';
import {
  gradeColor,
  gradingUniforms,
  hueDirection,
  IDENTITY_GRADING,
  lerpGrading,
  lightnessTone,
  LUMA,
  NEUTRAL_PALETTE,
  PALETTE_GRADE_GLSL,
  paletteGrading,
  saturationGain,
  type PaletteGrading,
} from './paletteGrade';
import type { PaletteMode, PaletteSpec } from './types';

type RGBA = [number, number, number, number];

const luma = (c: readonly number[]) => c[0]! * LUMA[0] + c[1]! * LUMA[1] + c[2]! * LUMA[2];
/** 色差の大きさ（彩度の目安）。 */
const chroma = (c: readonly number[]) => {
  const y = luma(c);
  return Math.hypot(c[0]! - y, c[1]! - y, c[2]! - y);
};

const pal = (p: Partial<PaletteSpec>): PaletteSpec => ({ ...NEUTRAL_PALETTE, ...p });

/** sodium の黄色、ネオンの青、白、中間グレー、半透明のピンク（プリマルチプライド）。 */
const SAMPLES: RGBA[] = [
  [1.0, 0.78, 0.2, 1],
  [0.1, 0.4, 1.0, 1],
  [1, 1, 1, 1],
  [0.5, 0.5, 0.5, 1],
  [0.45, 0.1, 0.3, 0.5],
];

describe('paletteGrading — neutral point', () => {
  it('saturation 50 / lightness 50 maps to the identity for every hue-neutral mode', () => {
    for (const mode of ['complementary', 'triadic', 'rainbow'] as PaletteMode[]) {
      for (const hueOffset of [0, 123, 359]) {
        const g = paletteGrading(pal({ mode, hueOffset }));
        expect(g.sat).toBeCloseTo(0, 12);
        expect(g.gamma).toBeCloseTo(0, 12);
        expect(g.compress).toBe(0);
        expect(g.lift).toBe(0);
        expect(g.mono).toBe(0);
        expect(g.pull).toBe(0);
        expect(g.tint).toEqual([0, 0, 0]);
      }
    }
  });

  it('leaves colours unchanged at the neutral point', () => {
    const g = paletteGrading(NEUTRAL_PALETTE);
    for (const c of SAMPLES) {
      const out = gradeColor(c, g);
      for (let i = 0; i < 4; i++) expect(out[i]).toBeCloseTo(c[i]!, 9);
    }
  });

  it('all-zero uniforms (IDENTITY_GRADING) are the identity, so a missed upload never blanks the picture', () => {
    for (const c of SAMPLES) {
      const out = gradeColor(c, IDENTITY_GRADING);
      for (let i = 0; i < 4; i++) expect(out[i]).toBeCloseTo(c[i]!, 9);
    }
  });
});

describe('saturation', () => {
  it('is monotonic and 1 at 50', () => {
    let prev = -Infinity;
    for (let s = 0; s <= 100; s += 5) {
      const k = saturationGain(s);
      expect(k).toBeGreaterThan(prev);
      prev = k;
    }
    expect(saturationGain(50)).toBeCloseTo(1, 12);
  });

  it('recipe values 6..30 are clearly muted (≤ ~half the chroma)', () => {
    for (const s of [6, 10, 16, 22, 30]) {
      expect(saturationGain(s), `sat ${s}`).toBeLessThanOrEqual(0.52);
    }
    expect(saturationGain(6)).toBeLessThan(0.15);
  });

  it('vivid values boost, but stay bounded', () => {
    expect(saturationGain(70)).toBeGreaterThan(1.1);
    expect(saturationGain(100)).toBeLessThanOrEqual(1.5);
  });

  it('clamps out-of-range / NaN input', () => {
    expect(saturationGain(-20)).toBe(saturationGain(0));
    expect(saturationGain(500)).toBe(saturationGain(100));
    expect(saturationGain(Number.NaN)).toBeCloseTo(1, 12);
  });

  it('keeps luma while reducing chroma', () => {
    const g = paletteGrading(pal({ saturation: 30 }));
    const yellow = SAMPLES[0]!;
    const out = gradeColor(yellow, g);
    expect(luma(out)).toBeCloseTo(luma(yellow), 6);
    expect(chroma(out)).toBeLessThan(chroma(yellow) * 0.55);
  });
});

describe('lightness', () => {
  it('is identity at 50', () => {
    expect(lightnessTone(50)).toEqual({ compress: 0, gammaExp: 1, lift: 0 });
  });

  it('lightness 22 is noticeably darker (mid grey well below half)', () => {
    const g = paletteGrading(pal({ lightness: 22 }));
    const grey = gradeColor([0.5, 0.5, 0.5, 1], g);
    expect(grey[0]).toBeLessThan(0.32);
    const white = gradeColor([1, 1, 1, 1], g);
    expect(white[0]).toBeLessThan(0.75);
  });

  it('lightness 0 never grades to black — white keeps a clearly visible level', () => {
    const g = paletteGrading(pal({ lightness: 0, saturation: 0 }));
    const white = gradeColor([1, 1, 1, 1], g);
    expect(white[0]).toBeGreaterThan(0.3);
    const grey = gradeColor([0.5, 0.5, 0.5, 1], g);
    expect(grey[0]).toBeGreaterThan(0.2);
    // もともと暗い画（墨・ink 系）はほぼそのまま残る — 暗い Look を潰さない。
    const shadow = gradeColor([0.04, 0.04, 0.04, 1], g);
    expect(shadow[0]).toBeGreaterThan(0.035);
  });

  it('bright side lifts shadows without blowing out whites', () => {
    const g = paletteGrading(pal({ lightness: 100 }));
    const white = gradeColor([1, 1, 1, 1], g);
    for (let i = 0; i < 3; i++) expect(white[i]).toBeCloseTo(1, 9);
    const dark = gradeColor([0.1, 0.1, 0.1, 1], g);
    expect(dark[0]).toBeGreaterThan(0.25);
    expect(dark[0]).toBeLessThan(1);
    // 78 (vocab「明るい」) は持ち上がるが、白にはならない。
    const mid = gradeColor([0.4, 0.4, 0.4, 1], paletteGrading(pal({ lightness: 78 })));
    expect(mid[0]).toBeGreaterThan(0.45);
    expect(mid[0]).toBeLessThan(0.8);
  });

  it('never touches alpha, and keeps the premultiplied invariant for transparent pixels', () => {
    const extremes = [
      pal({ lightness: 0, saturation: 0, mode: 'mono' }),
      pal({ lightness: 100, saturation: 100, mode: 'analogous', hueOffset: 200 }),
    ];
    for (const p of extremes) {
      const g = paletteGrading(p);
      for (const c of SAMPLES) expect(gradeColor(c, g)[3]).toBe(c[3]);
      expect(gradeColor([0, 0, 0, 0], g)).toEqual([0, 0, 0, 0]);
    }
  });
});

describe('hue stays put under tone changes', () => {
  it('darkening / brightening scales RGB together (sodium yellow does not turn orange)', () => {
    const yellow = SAMPLES[0]!;
    for (const lightness of [0, 22, 78, 100]) {
      const out = gradeColor(yellow, paletteGrading(pal({ lightness })));
      // チャンネル比が保たれる = 色相・彩度比が変わらない（明るい側は lift で白へ寄るので除外）
      if (lightness < 50) {
        expect(out[1] / out[0], `lightness ${lightness}`).toBeCloseTo(yellow[1] / yellow[0], 6);
        expect(out[2] / out[0], `lightness ${lightness}`).toBeCloseTo(yellow[2] / yellow[0], 6);
      } else {
        expect(Math.max(out[0], out[1], out[2])).toBeLessThanOrEqual(1 + 1e-9);
      }
    }
  });
});

describe('mode', () => {
  it('mono collapses to near-monochrome tinted by hueOffset', () => {
    const grey = paletteGrading(pal({ mode: 'mono', saturation: 6, hueOffset: 0 }));
    const yellow = SAMPLES[0]!;
    const blue = SAMPLES[1]!;
    // saturation 6（墨）: ほぼ無彩色
    expect(chroma(gradeColor(yellow, grey))).toBeLessThan(chroma(yellow) * 0.1);
    expect(chroma(gradeColor(blue, grey))).toBeLessThan(chroma(blue) * 0.1);

    // saturation 32 / hue 330（ピンク）: どの色もピンク寄りの単色相になる
    const pink = paletteGrading(pal({ mode: 'mono', saturation: 32, hueOffset: 330 }));
    const dir = hueDirection(330);
    for (const c of [yellow, blue, [0.5, 0.5, 0.5, 1] as RGBA]) {
      const out = gradeColor(c, pink);
      const y = luma(out);
      const ch = [out[0] - y, out[1] - y, out[2] - y];
      const len = Math.hypot(ch[0]!, ch[1]!, ch[2]!);
      const cos = (ch[0]! * dir[0] + ch[1]! * dir[1] + ch[2]! * dir[2]) / len;
      expect(cos, `colour ${c.join(',')}`).toBeGreaterThan(0.9);
    }
  });

  it('analogous pulls hues toward hueOffset but keeps chroma magnitude', () => {
    const g = paletteGrading(pal({ mode: 'analogous', hueOffset: 130 }));
    const dir = hueDirection(130);
    const yellow = SAMPLES[0]!;
    const cosOf = (c: readonly number[]) => {
      const y = luma(c);
      const ch = [c[0]! - y, c[1]! - y, c[2]! - y];
      return (ch[0]! * dir[0] + ch[1]! * dir[1] + ch[2]! * dir[2]) / Math.hypot(...ch);
    };
    const out = gradeColor(yellow, g);
    expect(cosOf(out)).toBeGreaterThan(cosOf(yellow));
    expect(chroma(out)).toBeCloseTo(chroma(yellow), 6);
  });

  it('hueOffset has no effect outside mono / analogous (no rotation on top of the renderer hue)', () => {
    for (const mode of ['complementary', 'triadic', 'rainbow'] as PaletteMode[]) {
      const a = paletteGrading(pal({ mode, hueOffset: 0, saturation: 30, lightness: 30 }));
      const b = paletteGrading(pal({ mode, hueOffset: 200, saturation: 30, lightness: 30 }));
      expect(a).toEqual(b);
    }
  });
});

describe('recipe intents', () => {
  it('tadayou-sway-floor (sat 30 / lit 22) turns a vivid sodium yellow into a dark, muted one', () => {
    const g = paletteGrading({
      mode: 'complementary',
      hueOffset: 200,
      saturation: 30,
      lightness: 22,
    });
    const yellow = SAMPLES[0]!;
    const out = gradeColor(yellow, g);
    expect(luma(out)).toBeLessThan(luma(yellow) * 0.65);
    expect(chroma(out)).toBeLessThan(chroma(yellow) * 0.4);
    expect(Math.max(out[0], out[1], out[2])).toBeGreaterThan(0.2);
  });
});

describe('lerpGrading', () => {
  const a = paletteGrading({ mode: 'triadic', hueOffset: 10, saturation: 70, lightness: 60 });
  const b = paletteGrading({ mode: 'mono', hueOffset: 200, saturation: 10, lightness: 25 });

  it('hits both ends and clamps t', () => {
    expect(lerpGrading(a, b, 0)).toEqual(a);
    expect(lerpGrading(a, b, 1)).toEqual(b);
    expect(lerpGrading(a, b, -1)).toEqual(a);
    expect(lerpGrading(a, b, 2)).toEqual(b);
  });

  it('changes continuously across a mode switch (no jump at t = 0.5)', () => {
    const at = (t: number) => lerpGrading(a, b, t);
    const diff = (x: PaletteGrading, y: PaletteGrading) =>
      Math.max(
        Math.abs(x.sat - y.sat),
        Math.abs(x.mono - y.mono),
        Math.abs(x.compress - y.compress),
        Math.abs(x.gamma - y.gamma),
        ...x.tint.map((v, i) => Math.abs(v - y.tint[i]!)),
      );
    expect(diff(at(0.49), at(0.51))).toBeLessThan(0.05);
  });

  it('keeps the analogous pull direction when the other side does not pull', () => {
    const an = paletteGrading({ mode: 'analogous', hueOffset: 220, saturation: 50, lightness: 50 });
    const mid = lerpGrading(paletteGrading(NEUTRAL_PALETTE), an, 0.5);
    expect(mid.dir).toEqual(an.dir);
    expect(mid.pull).toBeCloseTo(an.pull / 2, 12);
  });
});

describe('shader side', () => {
  it('declares every uniform gradingUniforms() sets', () => {
    for (const u of gradingUniforms(IDENTITY_GRADING)) {
      expect(PALETTE_GRADE_GLSL).toContain(u.name);
    }
    expect(PALETTE_GRADE_GLSL).toContain('vec4 paletteGrade(vec4 col)');
  });
});
