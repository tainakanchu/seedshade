import { clamp } from '../lib/number.ts';
import { powerDb, RoomEstimator, type RoomSample } from './RoomEstimator.ts';
import { RoomRhythm } from './RoomRhythm.ts';

export const WINDOW_SIZE = 2048;
export const SILENCE_MS = 4000; // 拍の隙間や短いフィルでは自動送りを止めない
const FLOOR_DB = -60;
const NOISE_MARGIN_DB = 6;
const TARGET_DB = -20; // 手動トリム 1.5 倍でも瞬間的な山を残せる RMS
const BOOST_SEC = 90; // ブレイクで急に持ち上げない
const CUT_SEC = 20; // 数小節のドロップを残しつつ、大音量が続けば 1 分で差の約 95% を解消
const MAX_BOOST_DB = 24;
const MAX_CUT_DB = 18;

export interface WaveFeatures {
  peak: number;
  power: number;
  bass: number;
  high: number;
}

/**
 * AnalyserNode の float 波形と WAV の同じ長さの窓を共通処理する。
 * 8 bit の周波数表示は上下でクリップするので、比率は波形から直接求める。
 * 各窓で DC を除き、一次フィルタを 2 段重ねて低域・高域のパワーを近似する。
 * 窓どうしは重なるのでフィルタの内部状態を次の窓に持ち越さない。
 */
export function measureWave(wave: Float32Array, sampleRate: number, out: WaveFeatures): void {
  const lowK = 1 - Math.exp((-2 * Math.PI * 200) / sampleRate);
  const highK = 1 - Math.exp((-2 * Math.PI * 2000) / sampleRate);
  let peak = 0;
  let mean = 0;
  for (let i = 0; i < wave.length; i++) {
    const x = wave[i];
    mean += x;
    peak = Math.max(peak, Math.abs(x));
  }
  mean /= wave.length;
  let low1 = 0,
    low2 = 0,
    high1 = 0,
    high2 = 0;
  let power = 0,
    bass = 0,
    high = 0;
  for (let i = 0; i < wave.length; i++) {
    const x = wave[i] - mean;
    low1 += lowK * (x - low1);
    low2 += lowK * (low1 - low2);
    high1 += highK * (x - high1);
    high2 += highK * (x - high1 - high2);
    const treble = x - high1 - high2;
    power += x * x;
    bass += low2 * low2;
    high += treble * treble;
  }
  out.peak = peak;
  out.power = power / wave.length;
  out.bass = bass / wave.length;
  out.high = high / wave.length;
}

function emptySample(): RoomSample {
  return { power: 0, bass: 0, high: 0, onsets: 0, regularity: 0 };
}

/** 描画とオフライン解析共通の時計。時刻は単調増加するミリ秒。 */
export class SignalAnalysis {
  readonly room = new RoomEstimator();
  readonly wave: WaveFeatures = { peak: 0, power: 0, bass: 0, high: 0 };
  silent = true;
  audible = false;
  gainDb = 0;
  gateDb = FLOOR_DB;
  private lastSound = -Infinity;
  private second = -1;
  private sum = emptySample();
  private frames = 0;
  private minDb = Infinity;
  private maxDb = -Infinity;
  private peakPower = 0;
  private readonly rhythm = new RoomRhythm();

  get gain(): number {
    return 10 ** (this.gainDb / 20);
  }

  update(wave: Float32Array, sampleRate: number, nowMs: number): boolean {
    measureWave(wave, sampleRate, this.wave);
    if (!Number.isFinite(this.wave.peak)) return false;
    this.observe(this.wave, nowMs);
    return true;
  }

  observe(wave: WaveFeatures, nowMs: number): void {
    const second = Math.floor(nowMs / 1000);
    if (second !== this.second) {
      this.flush();
      this.second = second;
    }

    const db = powerDb(wave.power);
    this.minDb = Math.min(this.minDb, db);
    this.maxDb = Math.max(this.maxDb, db);
    this.peakPower = Math.max(this.peakPower, wave.peak ** 2);
    this.frames++;
    this.audible = db > this.gateDb;
    if (this.audible) this.lastSound = nowMs;
    this.silent = nowMs - this.lastSound >= SILENCE_MS;

    this.sum.onsets += this.rhythm.observe(wave, this.audible, nowMs);
    if (this.audible) {
      this.sum.power += wave.power;
      this.sum.bass += wave.bass;
      this.sum.high += wave.high;
    }
  }

  /** WAV の末尾でも直近の秒を確定できるようにする。 */
  flush(): void {
    if (!this.frames) return;
    // 小さく平坦な背景音だけから床を学習する。音楽でゲートを押し上げず、
    // 静かになればすぐ下げる。完全ゼロはマイクのノイズを表さない。
    // 一定の小音量の純音は低いクレストファクターで床ノイズと区別する。
    const stationary =
      this.frames >= 5 &&
      this.maxDb - this.minDb < 2 &&
      (this.maxDb < -54 || powerDb(this.peakPower) - this.maxDb > 6);
    if (this.maxDb > -110 && this.maxDb < -44 && stationary) {
      this.gateDb = Math.max(FLOOR_DB, this.minDb + NOISE_MARGIN_DB);
    } else if (this.maxDb < this.gateDb - NOISE_MARGIN_DB) {
      this.gateDb = FLOOR_DB;
    }
    const s = this.sum;
    s.power /= this.frames;
    s.bass /= this.frames;
    s.high /= this.frames;
    const db = powerDb(s.power);
    // ゲート下では前のゲインを保持。短い休符のたびに基準を下げない。
    if (db > this.gateDb) {
      const target = clamp(TARGET_DB - db, -MAX_CUT_DB, MAX_BOOST_DB);
      const tau = target > this.gainDb ? BOOST_SEC : CUT_SEC;
      this.gainDb += (target - this.gainDb) * (1 - Math.exp(-1 / tau));
    }
    s.regularity = this.rhythm.regularity();
    this.room.update(this.second, s);
    this.resetSecond();
  }

  private resetSecond(): void {
    this.sum = emptySample();
    this.frames = 0;
    this.minDb = Infinity;
    this.maxDb = -Infinity;
    this.peakPower = 0;
  }

  interrupt(): void {
    this.room.interrupt();
    this.gateDb = FLOOR_DB;
    this.resetSecond();
    this.rhythm.reset();
    this.lastSound = -Infinity;
    this.silent = true;
    this.audible = false;
  }
}
