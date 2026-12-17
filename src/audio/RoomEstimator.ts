import { clamp, clamp01 } from '../lib/number.ts';

export type RoomMode = 'OPEN' | 'WARM' | 'GROOVE' | 'PEAK' | 'INPUT_ERROR';

export interface RoomState {
  mode: RoomMode;
  /** 短い落ち込みと、音量が戻った最初の 1 更新。タイムアウト・入力断では明けを発火しない。 */
  breakActive: boolean;
  breakEnded: boolean;
  /** 同じ 30 秒の音量を、イベント全体と直近 15 分で別々に評価。 */
  energy: number;
  venueEnergy: number;
  /** 短期と中期の差。±12 dB で ±1。 */
  trend: number;
  /** 最新 1 秒の実測打音数、30 秒の密度（毎秒 4 回で 1）、反復の強さ。 */
  onsets: number;
  density: number;
  groove: number;
  brightness: number;
  bassRatio: number;
  /** 直近 15 分の分布に使えた有音秒数。 */
  historySeconds: number;
}

export const OPEN_ROOM: Readonly<RoomState> = {
  mode: 'OPEN',
  breakActive: false,
  breakEnded: false,
  energy: 0,
  venueEnergy: 0,
  trend: 0,
  onsets: 0,
  density: 0,
  groove: 0,
  brightness: 0,
  bassRatio: 0,
  historySeconds: 0,
};

export interface RoomSample {
  /** 1 秒間の平均パワー。ゲート以下はすべて 0 とする。 */
  power: number;
  bass: number;
  high: number;
  onsets: number;
  regularity: number;
}

interface Observation extends RoomSample {
  time: number;
}

const SHORT = 30; // 120 BPM で約 15 小節
const MEDIUM = 180; // 1 曲程度
const VENUE = 900; // 会場の直近の音量に適応する 15 分
const EVENT_DECAY = 1 - Math.exp(-1 / (3 * 3600)); // 数時間の間に古い上下限をゆっくり忘れる
const CONFIRM = 30; // 単発の歓声や短いフィルをまたぐ
const RISE_CONFIRM = 60; // BGM の短い盛り上がりと区別するため、GROOVE・PEAK への上昇は 2 窓待つ
const MIN_STAY = 120; // 同じ曲の中で何度も往復しない
const PEAK_COOLDOWN = 300; // PEAK を抜けてからおよそ 1 曲は再突入しない
const MIN_HISTORY = 60; // 開始直後の数サンプルで長期基準や PEAK を決めない
const MIN_SPAN_DB = 12; // 定常音の 1 dB 未満の揺れを分布の両端に拡大しない
const LOW_QUANTILE = 0.2; // 曲間の小音量や単発の大音量を基準にしない
const HIGH_QUANTILE = 0.9;

// 低域比はマイクの特性に左右される。実測打音と反復に加え、イベントの
// 大音量帯から 8 dB（パワー約 1/6）以上離れた BGM でないことを確認する。
const GROOVE_MIN = 0.6; // 短期窓の過半で反復があること
const GROOVE_HOLD = 0.3; // 一時的にシンコペーションやフィルが入っても抜けにくくする
const GROOVE_HEADROOM_DB = 8;
const MIN_ONSETS = 1.25; // 半テンポの 85 BPM で多少取りこぼしても許容
const DENSE_ONSETS = 4; // 120 BPM の 8 分音符で密度 1
const PEAK_GROOVE = 0.75; // 30 秒の大半で強い反復がある
const PEAK_ENERGY = 0.8; // 長期上限（0.9）付近
const PEAK_ONSETS = 2; // 少なくとも 120 BPM の四つ打ち相当の打音
const WARM_RISE_DB = 2.5;

// ブレイクは通常のモード遷移から分離。1 小節程度で検知し、復帰は 1 秒で反映。
// 4 dB のヒステリシスで小さな揺り戻しを除き、長い静寂は新たな OPEN とする。
const DROP_WINDOW = 2;
const MAX_OBSERVATION_GAP = 2; // 比較窓が丸ごと欠測したら、復帰の瞬間をブレイク明けとみなさない
const DROP_DB = 9; // パワーが約 1/8 まで低下
const RETURN_DB = 5;
const MAX_BREAK = 20; // 短期窓より短く打ち切り、静かな次の曲を待ち続けない
const QUIET_RESET = 15; // 休符を超える連続無音なら滞在時間にかかわらず OPEN に戻す

export function powerDb(power: number): number {
  return 10 * Math.log10(Math.max(1e-12, power));
}

function relativeEnergy(db: number, low: number, high: number): number {
  const span = Math.max(MIN_SPAN_DB, high - low);
  return clamp01(0.5 + (0.8 * (db - (low + high) / 2)) / span);
}

function summarize(history: Observation[], from: number, to: number): RoomSample {
  const s: RoomSample = { power: 0, bass: 0, high: 0, onsets: 0, regularity: 0 };
  let n = 0;
  for (let i = history.length - 1; i >= 0; i--) {
    const v = history[i];
    if (v.time <= from) break;
    if (v.time > to) continue;
    n++;
    s.power += v.power;
    s.bass += v.bass;
    s.high += v.high;
    s.onsets += v.onsets;
    s.regularity += v.regularity;
  }
  if (n > 0) {
    s.power /= n;
    s.bass /= n;
    s.high /= n;
    s.onsets /= n;
    s.regularity /= n;
  }
  return s;
}

/** 時刻（秒）と 1 秒分の特徴量だけで更新する。履歴は最大 900 件。 */
export class RoomEstimator {
  private readonly history: Observation[] = [];
  private state: RoomState = OPEN_ROOM;
  private entered = 0;
  private candidate: RoomMode = 'OPEN';
  private since = 0;
  private peakAllowed = 0;
  private eventLow = Infinity;
  private eventHigh = -Infinity;
  private lastSound = -Infinity;
  private breakStart = -Infinity;
  private breakLevel = 0;

  get current(): Readonly<RoomState> {
    return this.state;
  }

  /** 入力断やタブ休止は楽曲のブレイクとして数えない。 */
  interrupt(): void {
    this.history.length = 0;
    this.candidate = 'OPEN';
    this.state = OPEN_ROOM;
    this.eventLow = Infinity;
    this.eventHigh = -Infinity;
    this.lastSound = this.breakStart = -Infinity;
    this.peakAllowed = 0;
  }

  private checkBreak(time: number, sample: RoomSample) {
    if (this.state.breakActive) {
      const returned = powerDb(sample.power) >= this.breakLevel - RETURN_DB;
      return {
        breakActive: !returned && time - this.breakStart < MAX_BREAK,
        breakEnded: returned,
      };
    }
    // タイムアウト直後は比較窓から元の山が消えるまで同じ落ち込みを再検出しない。
    if (time - this.breakStart > SHORT + DROP_WINDOW && this.state.groove >= GROOVE_MIN) {
      const tail = summarize(this.history, time - DROP_WINDOW, time);
      const before = summarize(this.history, time - DROP_WINDOW - SHORT, time - DROP_WINDOW);
      if (powerDb(before.power) - powerDb(tail.power) >= DROP_DB) {
        this.breakLevel = powerDb(before.power);
        this.breakStart = time;
        return { breakActive: true, breakEnded: false };
      }
    }
    return { breakActive: false, breakEnded: false };
  }

  update(time: number, sample: RoomSample): Readonly<RoomState> {
    const last = this.history.at(-1);
    if (last && time <= last.time) return this.state;
    const gap = last ? time - last.time : 0;
    if (gap >= SHORT) this.interrupt();
    else if (gap > MAX_OBSERVATION_GAP) this.since = time;
    if (!this.history.length) this.entered = time;
    if (sample.power > 0) this.lastSound = time;
    this.history.push({ time, ...sample });
    while (this.history[0].time <= time - VENUE) this.history.shift();

    const recent = summarize(this.history, time - SHORT, time);
    const medium = summarize(this.history, time - MEDIUM, time);
    const db = powerDb(recent.power);
    // 無音を分布から除外。15 分の分位点が外側へ動けば即座に記憶し、内側へは
    // 有音時にだけ時定数 3 時間で追従する。長時間大音量でも開場時の基準が残る。
    const levels = this.history
      .filter((v) => v.power > 0)
      .map((v) => powerDb(v.power))
      .sort((a, b) => a - b);
    const n = levels.length;
    const low = levels[Math.floor((n - 1) * LOW_QUANTILE)] ?? 0;
    const high = levels[Math.floor((n - 1) * HIGH_QUANTILE)] ?? 0;
    if (n >= MIN_HISTORY && sample.power > 0) {
      this.eventLow =
        low <= this.eventLow ? low : this.eventLow + (low - this.eventLow) * EVENT_DECAY;
      this.eventHigh =
        high >= this.eventHigh ? high : this.eventHigh + (high - this.eventHigh) * EVENT_DECAY;
    }
    const venueEnergy = n ? relativeEnergy(db, low, high) : 0;
    const energy = Number.isFinite(this.eventHigh)
      ? relativeEnergy(db, this.eventLow, this.eventHigh)
      : venueEnergy;
    const trend = clamp((db - powerDb(medium.power)) / MIN_SPAN_DB, -1, 1);
    const density = clamp01(recent.onsets / DENSE_ONSETS);
    const groove = clamp01(recent.regularity) * clamp01(recent.onsets / MIN_ONSETS);
    const bassRatio = clamp01(recent.bass / Math.max(1e-12, recent.power));
    const brightness = clamp01(recent.high / Math.max(1e-12, recent.power));
    const quiet = time - this.lastSound >= QUIET_RESET;
    const event =
      quiet || gap > MAX_OBSERVATION_GAP
        ? { breakActive: false, breakEnded: false }
        : this.checkBreak(time, sample);

    const mode = this.state.mode;
    const dancing = mode === 'GROOVE' || mode === 'PEAK';
    let next: RoomMode = 'OPEN';
    if (
      groove >= (dancing ? GROOVE_HOLD : GROOVE_MIN) &&
      recent.onsets >= MIN_ONSETS &&
      db >= this.eventHigh - GROOVE_HEADROOM_DB
    ) {
      next =
        n >= MIN_HISTORY &&
        time >= this.peakAllowed &&
        energy >= PEAK_ENERGY &&
        groove >= PEAK_GROOVE &&
        recent.onsets >= PEAK_ONSETS
          ? 'PEAK'
          : 'GROOVE';
    } else if (trend * MIN_SPAN_DB >= WARM_RISE_DB) next = 'WARM';

    if (quiet) next = 'OPEN';
    else if (event.breakActive) next = mode;
    if (next !== this.candidate) {
      this.candidate = next;
      this.since = time;
    }
    const rising = next === 'PEAK' || (next === 'GROOVE' && !dancing);
    const confirmed = time - this.since >= (rising ? RISE_CONFIRM : CONFIRM);
    if (!quiet && (!confirmed || time - this.entered < MIN_STAY)) next = mode;
    if (next !== mode) {
      if (mode === 'PEAK') this.peakAllowed = time + PEAK_COOLDOWN;
      this.entered = time;
    }
    this.state = {
      mode: next,
      ...event,
      energy,
      venueEnergy,
      trend,
      onsets: sample.onsets,
      density,
      groove,
      brightness,
      bassRatio,
      historySeconds: n,
    };
    return this.state;
  }
}
