import { describe, expect, it } from 'vitest';
import { RoomEstimator, type RoomMode, type RoomSample } from './RoomEstimator';
import {
  measureWave,
  SignalAnalysis,
  SILENCE_MS,
  WINDOW_SIZE,
  type WaveFeatures,
} from './SignalAnalysis';

const rate = 48000;
function period(
  kind: 'kick' | 'bgm' | 'voice' | 'noise' | 'sustained' | 'mic' | 'breakbeat',
): WaveFeatures[] {
  // 60 fps で 1 周期分だけ波形から計測。約 171 BPM では 4 拍が 84 フレーム。
  const length = kind === 'breakbeat' ? 84 : 60;
  return Array.from({ length }, (_, frame) => {
    const wave = new Float32Array(WINDOW_SIZE);
    for (let i = 0; i < wave.length; i++) {
      const t = (length + frame + 1) / 60 + (i - wave.length) / rate;
      const tone = (hz: number) => Math.sin(2 * Math.PI * hz * t);
      if (kind === 'kick') wave[i] = 0.9 * Math.exp(-12 * (t % 0.5)) * tone(70) + 0.12 * tone(480);
      if (kind === 'sustained') {
        // 50 Hz の持続音に 85 Hz のキックを重ねる。低音が 3 倍に跳ねることはない。
        wave[i] = 0.35 * tone(50) + 0.35 * Math.exp(-20 * (t % 0.5)) * tone(85);
      }
      if (kind === 'mic') {
        // キックの低音はほとんど残らず、アタックと反射音だけが中高域にある。
        const time = t % 0.5;
        const hit = Math.exp(-20 * time) + 0.3 * Math.exp(-20 * ((time + 0.42) % 0.5));
        wave[i] = 0.15 * tone(540) + hit * (0.02 * tone(80) + 0.32 * tone(2650));
      }
      if (kind === 'breakbeat') {
        // 1 拍目と 3 拍目の裏にキック、2・4 拍にスネア、8 分でハイハット。
        const beat = t / 0.35;
        const kick = Math.exp(-8 * (beat % 4)) + Math.exp(-8 * ((beat + 1.5) % 4));
        const snare = Math.exp(-10 * ((beat + 1) % 2));
        const hat = Math.exp(-20 * (beat % 0.5));
        wave[i] =
          0.15 * tone(50) +
          0.4 * kick * tone(90) +
          0.35 * snare * tone(2300) +
          0.08 * hat * tone(6500);
      }
      if (kind === 'bgm') wave[i] = (0.4 + 0.2 * tone(3)) * tone(520);
      if (kind === 'voice') wave[i] = (0.45 + 0.15 * tone(7) + 0.15 * tone(5)) * tone(760);
      if (kind === 'noise') wave[i] = tone(1300);
    }
    const out = { peak: 0, power: 0, bass: 0, high: 0 };
    measureWave(wave, rate, out);
    return out;
  });
}

function sample(db: number, beat = false): RoomSample {
  const power = 10 ** (db / 10);
  return {
    power,
    bass: power * (beat ? 0.55 : 0.04),
    high: power * 0.08,
    onsets: beat ? 2 : 0,
    regularity: beat ? 1 : 0,
  };
}

describe('実音からの拍の反復', () => {
  it.each(['sustained', 'mic', 'breakbeat'] as const)(
    '%s で低域比や連続する間隔に頼らず GROOVE を検出する',
    (kind) => {
      const s = new SignalAnalysis();
      const frames = period(kind);
      let onsets = 0;
      for (let i = 0; i < 180 * 60; i++) {
        s.observe(frames[i % frames.length], (i * 1000) / 60);
        if ((i + 1) % 60 === 0) {
          s.flush();
          onsets += s.room.current.onsets;
        }
      }
      const room = s.room.current;
      if (kind === 'mic') expect(room.bassRatio).toBeLessThan(0.1);
      if (kind !== 'breakbeat') expect(onsets / 180).toBeCloseTo(2, 1);
      expect(room.groove).toBeGreaterThan(0.7);
      expect(room.mode).toBe('GROOVE');
    },
  );
});

describe('音声の長期推定', () => {
  it('無音 → 小さい BGM → 徐々に上昇 → 四つ打ち → ブレイク → ピーク → 会話帯域', () => {
    const signal = new SignalAnalysis();
    let sec = 0;
    function play(kind: Parameters<typeof period>[0], count: number, from: number, to = from) {
      const frames = period(kind);
      for (let i = 0; i < count; i++, sec++) {
        const amp = from * (to / from) ** (i / count);
        frames.forEach((f, j) =>
          signal.observe(
            {
              peak: f.peak * amp,
              power: f.power * amp ** 2,
              bass: f.bass * amp ** 2,
              high: f.high * amp ** 2,
            },
            sec * 1000 + (j * 1000) / 60,
          ),
        );
        signal.flush();
      }
      return signal.room.current;
    }
    expect(play('noise', 20, 0.0001).energy).toBe(0);
    expect(signal.silent).toBe(true);
    expect(play('bgm', 150, 0.024).mode).toBe('OPEN');
    expect(signal.silent).toBe(false);
    expect(signal.gainDb).toBeGreaterThan(15);
    const warm = play('bgm', 200, 0.024, 0.15);
    expect(warm.mode).toBe('WARM');
    expect(warm.trend).toBeGreaterThan(0.2);
    const groove = play('kick', 240, 0.12);
    expect(groove.mode).toBe('GROOVE');
    expect(groove.groove).toBeGreaterThan(0.9);
    expect(groove.density).toBeCloseTo(0.5);
    const rest = play('bgm', 8, 0.009);
    expect(rest).toMatchObject({ mode: 'GROOVE', breakActive: true, breakEnded: false });
    expect(rest.trend).toBeLessThan(0);
    expect(play('kick', 1, 0.85)).toMatchObject({
      mode: 'GROOVE',
      breakActive: false,
      breakEnded: true,
    });
    expect(play('kick', 1, 0.85).breakEnded).toBe(false);
    const peak = play('kick', 220, 0.85);
    expect(peak.mode).toBe('PEAK');
    expect(peak.energy).toBeGreaterThan(0.8);
    expect(signal.gainDb).toBeLessThan(0);
    const voice = play('voice', 200, 1);
    expect(voice.energy).toBeGreaterThan(0.8);
    expect(voice.mode).toBe('OPEN');
    expect(voice.groove).toBe(0);
    expect(voice.historySeconds).toBe(900);
  });

  it('同じ変化ならマイク感度が 30 dB 違っても同じ評価になる', () => {
    const a = new RoomEstimator();
    const b = new RoomEstimator();
    for (let t = 0; t < 330; t++) {
      const db = t < 180 ? -25 : -10;
      a.update(t, sample(db, t >= 180));
      b.update(t, sample(db - 30, t >= 180));
    }
    expect(a.current.mode).toBe('PEAK');
    expect(a.current.mode).toBe(b.current.mode);
    expect(a.current.energy).toBeCloseTo(b.current.energy);
    expect(a.current.trend).toBeCloseTo(b.current.trend);
  });

  it('短い落ち込み、最低滞在、PEAK の再突入抑制、入力断を区別する', () => {
    const estimator = new RoomEstimator();
    let now = 0;
    function play(s: RoomSample, seconds: number) {
      for (let i = 0; i < seconds; i++) estimator.update(now++, s);
      return estimator.current.mode;
    }
    const bgm = sample(-40);
    const loud = sample(-10, true);
    expect(play(bgm, 180)).toBe('OPEN');
    expect(play(loud, 28)).toBe('OPEN');
    expect(play(loud, 80)).toBe('PEAK');
    expect(play(bgm, 50)).toBe('PEAK');
    expect(play(loud, 120)).toBe('PEAK');
    expect(play(bgm, 16)).toBe('PEAK');
    expect(play(loud, 60)).toBe('PEAK');
    expect(play(bgm, 25)).toBe('PEAK');
    expect(estimator.current).toMatchObject({ breakActive: false, breakEnded: false });
    expect(play(bgm, 60)).toBe('OPEN');
    expect(play(loud, 160)).toBe('GROOVE');
    expect(play(loud, 240)).toBe('PEAK');
    play(bgm, 5);
    expect(estimator.current.breakActive).toBe(true);
    estimator.interrupt();
    expect(estimator.current).toMatchObject({
      mode: 'OPEN',
      energy: 0,
      historySeconds: 0,
      breakActive: false,
      breakEnded: false,
    });
  });

  it('長いピークは 15 分の分布が追いついても残り、60 秒の無音明けは新たに確認する', () => {
    const estimator = new RoomEstimator();
    const loud = sample(-10, true);
    const silence = sample(-Infinity);
    for (let t = 0; t < 2400; t++) estimator.update(t, t < 300 ? sample(-36) : loud);
    expect(estimator.current.mode).toBe('PEAK');
    expect(estimator.current.energy).toBeGreaterThan(0.8);
    expect(estimator.current.venueEnergy).toBeCloseTo(0.5);
    expect(estimator.current.historySeconds).toBe(900);
    const modes: RoomMode[] = [];
    for (let t = 2400; t < 2490; t++) {
      const r = estimator.update(t, t < 2460 ? silence : loud);
      if (r.mode !== modes.at(-1)) modes.push(r.mode);
      expect(r.breakEnded).toBe(false);
    }
    expect(modes).toEqual(['PEAK', 'OPEN']);
  });

  it('ブレイク中に描画が止まった場合は、欠測後に古い明けの合図を出さない', () => {
    const estimator = new RoomEstimator();
    for (let t = 0; t < 150; t++) estimator.update(t, sample(-18, true));
    for (let t = 150; t < 154; t++) estimator.update(t, sample(-35));
    expect(estimator.current.breakActive).toBe(true);
    expect(estimator.update(178, sample(-18, true))).toMatchObject({
      mode: 'GROOVE',
      breakActive: false,
      breakEnded: false,
      historySeconds: 155,
    });
  });

  it('短い描画停止で会場の分布を捨てず、欠測時間も有音秒数に足さない', () => {
    const s = new SignalAnalysis();
    const music = { ...sample(-32), peak: 0.1 };
    for (let t = 0; t < 180; t++) s.observe(music, t * 1000);
    s.observe(music, 185000);
    s.flush();
    expect(s.room.current.historySeconds).toBe(181);
    s.observe(music, 245000);
    s.flush();
    expect(s.room.current.historySeconds).toBe(1);
  });

  it('低音を含む大音量でも、間隔が不規則なら PEAK にしない', () => {
    const estimator = new RoomEstimator();
    const modes = new Set<string>();
    for (let i = 0; i < 450; i++) {
      modes.add(
        estimator.update(i, i < 180 ? sample(-40) : { ...sample(-8, true), regularity: 0.3 }).mode,
      );
    }
    expect(modes.has('PEAK')).toBe(false);
    expect(modes.has('GROOVE')).toBe(false);
  });
});

describe('入力のゲートと自動ゲイン', () => {
  it('実時間 4 秒の静けさで停止し、音が戻れば解除する', () => {
    const s = new SignalAnalysis();
    const loud = { ...sample(-22), peak: 0.2 };
    const quiet = { ...sample(-80), peak: 0.0003 };
    s.observe(loud, 0);
    for (let ms = 100; ms < SILENCE_MS; ms += 100) s.observe(quiet, ms);
    expect(s.silent).toBe(false);
    s.observe(quiet, SILENCE_MS);
    expect(s.silent).toBe(true);
    s.observe(loud, SILENCE_MS + 100);
    expect(s.silent).toBe(false);
  });

  it('持続する床ノイズには追従せず、小音量は 90 秒、大音量は 20 秒の時定数で補正する', () => {
    const s = new SignalAnalysis();
    let time = 0;
    function run(seconds: number, db: number) {
      for (let i = 0; i < seconds; i++, time++) {
        const f = sample(db);
        for (let j = 0; j < 10; j++)
          s.observe({ ...f, peak: 3 * Math.sqrt(f.power) }, time * 1000 + j * 100);
        s.flush();
      }
      return s.gainDb;
    }
    expect(run(600, -51)).toBe(0);
    expect(s.silent).toBe(true);
    const start = run(90, -40);
    expect(start).toBeCloseTo(20 * (1 - Math.exp(-1)));
    expect(run(15, -75)).toBe(start);
    expect(run(20, -8)).toBeCloseTo(-12 + (start + 12) * Math.exp(-1));
    expect(run(600, 0)).toBeCloseTo(-18);
    expect(run(600, -40)).toBeLessThanOrEqual(24);
  });

  it('NaN を履歴に入れず、高域の多い波形と低域の多い波形を区別する', () => {
    const s = new SignalAnalysis();
    const wave = new Float32Array(WINDOW_SIZE);
    wave[523] = Number.NaN;
    expect(s.update(wave, rate, 0)).toBe(false);
    for (const hz of [90, 6000]) {
      for (let i = 0; i < wave.length; i++) wave[i] = Math.sin((2 * Math.PI * hz * i) / rate);
      expect(s.update(wave, rate, hz)).toBe(true);
      expect(s.wave.high > s.wave.bass).toBe(hz === 6000);
      expect(s.wave.power).toBeCloseTo(0.5, 1);
    }
  });
});
