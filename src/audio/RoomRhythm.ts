import { clamp01 } from '../lib/number.ts';
import type { WaveFeatures } from './SignalAnalysis.ts';

// 60 Hz で 12 秒分。80 BPM でも 4 小節あり、1 曲内のテンポ変化にも追従できる。
const HZ = 60;
const WINDOW_SECONDS = 12;
const SIZE = HZ * WINDOW_SECONDS;
const MIN_LAG = (60 * HZ) / 200;
const MAX_LAG = (60 * HZ) / 80; // 85 と 170 のどちらでも反復を拾う
const RESET_GAP = 1.5 * HZ; // 短い描画停止では 12 秒の反復を捨てず、長い休止でだけリセット
const MAX_GAP = HZ / 10; // 100 ms を超える欠測を補間して拍を作らない
const BAND_FLOOR = 0.003; // 前後の総パワーの和に対して約 −25 dB。弱い帯域での比の発散を防ぐ
const FLUX_LIMIT = 1; // 対数差の外れ値を抑え、ゲートを跨ぐ一発で相関を支配させない
const MIN_SHIFT = 0.005; // 低域・高域の構成比が計 0.5 ポイントも動かない緩い音量変調を除く
const ATTACK_RATIO = 4; // 同じ音色でも 1 フレームで 6 dB 上がれば鋭いアタック
const HIGH_WEIGHT = 4; // 低域と全帯域は相関が強い。ハイハットやスネアの立ち上がりに全体の 2/3 を配分
const MIN_FLUX = 0.05; // 約 5% 未満のパワーの揺れは無視
const PEAK_FACTOR = 1.25; // 密な音では窓平均を明確に超えた局所最大だけを数える
const REFRACTORY = 0.75; // 裏拍や反響をまとめ、次の拍には 1/4 拍の揺れを許す
const DEFAULT_PERIOD = HZ / 2; // 周期が未確定の間だけ 120 BPM 相当の間隔を使う
// 同程度に反復する倍テンポがあれば、速い曲で打音を交互に捨てない。
const OCTAVE_SUPPORT = 0.7;
const PERIOD_TOLERANCE = 0.03; // 約 1 フレームの誤差を許す
const STABLE_BONUS = 0.1; // 窓が入れ替わっても同じ周期を観測できれば弱い反復も採用
// 1・2・4 拍の正規化自己相関の平均。偶然の弱い一致を除き、各ラグで
// 一貫して強い山が出るところで飽和。隣り合う打音の等間隔性は要求しない。
const WEAK = 0.3;
const STRONG = 0.6;

function rise(value: number, previous: number, floor: number): number {
  return value > previous ? Math.log((value + floor) / (previous + floor)) : 0;
}

/** 実音専用。映像用の TempoTracker の手動設定・自走・音量補正とは独立。 */
export class RoomRhythm {
  private readonly envelope = new Float32Array(SIZE);
  private readonly centered = new Float32Array(SIZE);
  private readonly correlation = new Float32Array(4 * MAX_LAG + 1);
  private readonly periods = new Float32Array(WINDOW_SECONDS);
  private head = 0;
  private filled = 0;
  private tick = -Infinity;
  private power = 0;
  private bass = 0;
  private high = 0;
  private flux = 0;
  private previousFlux = 0;
  private lastPeak = -Infinity;
  private period = DEFAULT_PERIOD;
  private threshold = MIN_FLUX;

  reset(): void {
    this.periods.fill(0);
    this.filled = 0;
    this.tick = -Infinity;
    this.flux = this.previousFlux = 0;
    this.lastPeak = -Infinity;
    this.period = DEFAULT_PERIOD;
    this.threshold = MIN_FLUX;
  }

  /** 描画間隔の揺れを固定周期に直す。戻り値は観測したオンセットの数。 */
  observe(wave: WaveFeatures, audible: boolean, nowMs: number): number {
    const tick = Math.round((nowMs * HZ) / 1000);
    if (tick <= this.tick) return 0;
    const power = audible ? wave.power : 0;
    const bass = audible ? wave.bass : 0;
    const high = audible ? wave.high : 0;
    let count = 0;
    if (tick - this.tick > MAX_GAP) {
      if (tick - this.tick > RESET_GAP) this.reset();
      else {
        while (this.tick < tick) {
          this.tick++;
          this.push(0);
        }
      }
      this.tick = tick;
      this.power = power;
      this.bass = bass;
      this.high = high;
      return 0;
    }
    while (this.tick < tick) {
      const remaining = tick - this.tick;
      const p = this.power + (power - this.power) / remaining;
      const b = this.bass + (bass - this.bass) / remaining;
      const h = this.high + (high - this.high) / remaining;
      const flux = this.bandFlux(p, b, h);
      this.tick++;
      if (this.push(Math.min(FLUX_LIMIT, flux))) count++;
      this.power = p;
      this.bass = b;
      this.high = h;
    }
    return count;
  }

  private bandFlux(power: number, bass: number, high: number): number {
    if (power === 0) return 0;
    if (power < ATTACK_RATIO * this.power) {
      const shift =
        Math.abs(bass / power - this.bass / this.power) +
        Math.abs(high / power - this.high / this.power);
      if (shift < MIN_SHIFT) return 0;
    }
    // フィルタバンクの正の対数差。ゲインが一様に変わっても比は不変。
    const floor = BAND_FLOOR * (power + this.power);
    return (
      (rise(power, this.power, floor) +
        rise(bass, this.bass, floor) +
        HIGH_WEIGHT * rise(high, this.high, floor)) /
      (2 + HIGH_WEIGHT)
    );
  }

  private push(flux: number): boolean {
    // 3 点の三角窓で 1 フレーム程度のずれを吸収。局所最大は次の点で確定する。
    const value = (this.previousFlux + 2 * this.flux + flux) / 4;
    this.previousFlux = this.flux;
    this.flux = flux;
    const peak = this.envelope[(this.head + SIZE - 1) % SIZE];
    const left = this.envelope[(this.head + SIZE - 2) % SIZE];
    this.envelope[this.head] = value;
    this.head = (this.head + 1) % SIZE;
    this.filled = Math.min(SIZE, this.filled + 1);
    if (this.filled < 3 || peak <= left || peak < value || peak < this.threshold) return false;
    if (this.tick - this.lastPeak < REFRACTORY * this.period) return false;
    this.lastPeak = this.tick;
    return true;
  }

  /** 1 秒ごとに周期を更新。推定周期から架空のオンセットは補わない。 */
  regularity(): number {
    if (this.filled < SIZE) return 0;
    let mean = 0;
    for (let i = 0; i < SIZE; i++) mean += this.envelope[i];
    mean /= SIZE;
    this.threshold = Math.max(MIN_FLUX, mean * PEAK_FACTOR);
    const y = this.centered;
    for (let i = 0; i < SIZE; i++) y[i] = this.envelope[(this.head + i) % SIZE] - mean;

    const ac = this.correlation;
    for (let lag = 0; lag < ac.length; lag++) {
      let sum = 0;
      for (let i = lag; i < SIZE; i++) sum += y[i] * y[i - lag];
      ac[lag] = sum / (SIZE - lag);
    }
    // 4 拍分のラグを 1 点ずつ動かし、各拍での丸め誤差の累積を避ける。
    let best = 0;
    this.period = DEFAULT_PERIOD;
    for (let bar = 4 * MIN_LAG; bar <= 4 * MAX_LAG; bar++) {
      const score = (ac[Math.round(bar / 4)] + ac[Math.round(bar / 2)] + ac[bar]) / 3;
      if (score > best) {
        best = score;
        this.period = bar / 4;
      }
    }
    const half = this.period / 2;
    if (half >= MIN_LAG) {
      const faster =
        (ac[Math.round(half)] + ac[Math.round(2 * half)] + ac[Math.round(4 * half)]) / 3;
      if (faster > 0 && faster >= OCTAVE_SUPPORT * best) this.period = half;
    }
    const strength = ac[0] > 0 ? best / ac[0] : 0;
    const previous = this.periods[0];
    const matches = (period: number) => Math.abs(period - previous) <= PERIOD_TOLERANCE * previous;
    const stable = matches(this.period) || matches(this.period * 2) || matches(this.period / 2);
    this.periods.copyWithin(0, 1);
    this.periods[this.periods.length - 1] = strength > WEAK - STABLE_BONUS ? this.period : 0;
    return clamp01((strength + (stable ? STABLE_BONUS : 0) - WEAK) / (STRONG - WEAK));
  }
}
