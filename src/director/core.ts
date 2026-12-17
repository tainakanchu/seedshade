import type { RoomState } from '../audio/RoomEstimator.ts';
import { clamp01 } from '../lib/number.ts';
import type { Plan, Recipe } from './schema.ts';

// 地は短い曲をまたげる長さ。合っている間は曲間を急がず、最長でも約 2〜3 曲。
// 細部は地の途中に 2 回までを目安にし、直後の再遷移には余白を残す。
export const MIN_GROUND = 180;
export const MAX_GROUND = 600;
export const DETAIL_INTERVAL = 210;
const SETTLE = 45;
// 図は 20 数分に一度、1 曲の一部分だけ。地への帰りも 1 回として数える。
export const FIGURE_INTERVAL = 20 * 60;
const FIGURE_MIN = 60;
const FIGURE_MAX = 120;
// 一時的な再接続を待つ。手動のポン出しには 1 曲以上譲る。
export const ERROR_DELAY = 15;
export const MANUAL_PAUSE = 300;
// 直近 60 分で平均 3 分に 1 回以内。細部も含め、最後の 1 枠は退避用。
export const HOURLY_LIMIT = 20;
// room.energy はイベント全体の音量幅に対する位置。開始直後は幅が狭く、静かな曲でも高く出る。
// 有音で聴いた累計が WARMUP_SEC に達するまで、観測値を開幕の想定 ENERGY_PRIOR へ寄せる。
// 重みは累計の二乗。序盤の 20 分は想定寄り、40 分で観測値のみ。合成イベントの開幕 Ambient
// （約 22 分）を静かに保ち、House 以降のピークを潰さない長さに合わせた。
export const WARMUP_SEC = 2400;
export const ENERGY_PRIOR = 0.25;
// 観測の間が空いても、1 回に数える有音時間はこれまで。
const HEARD_STEP_MAX = 5;

export interface DirectorAudio {
  silent: boolean;
  tempoLocked?: boolean;
  room: Pick<
    RoomState,
    | 'mode'
    | 'energy'
    | 'venueEnergy'
    | 'groove'
    | 'density'
    | 'brightness'
    | 'breakEnded'
    | 'breakActive'
    | 'historySeconds'
  >;
}

export interface Candidate {
  name: string;
  score: number;
}

export interface DirectorState {
  recipes: readonly Recipe[];
  plan?: Plan;
  current: string | null;
  ground: string | null;
  since: number;
  lastDetail: number;
  figureUntil: number;
  nextFigure: number;
  errorSince: number | null;
  sheltered: boolean;
  pausedUntil: number;
  recent: string[];
  changes: number[];
  sequence: number;
  phase: string;
  top: Candidate[];
  target: number;
  observedAt: number | null;
  /** 有音（無音・入力異常を除く）で観測した累計秒。イベント中は戻さない。 */
  heardSeconds: number;
  heardAt: number | null;
}

export interface Action {
  kind: 'ground' | 'figure' | 'return' | 'safe' | 'details';
  name: string;
  reason: string;
  timing: 'break' | 'bar' | 'seconds';
}

export interface Decision {
  nextState: DirectorState;
  action: Action | null;
}

export function createDirector(recipes: readonly Recipe[], plan?: Plan): DirectorState {
  return {
    recipes,
    plan,
    current: null,
    ground: null,
    since: 0,
    lastDetail: 0,
    figureUntil: 0,
    nextFigure: FIGURE_INTERVAL,
    errorSince: null,
    sheltered: false,
    pausedUntil: 0,
    recent: [],
    changes: [],
    sequence: 0,
    phase: plan?.phases[0].title ?? (plan ? '1' : '全候補'),
    top: [],
    target: 0,
    observedAt: null,
    heardSeconds: 0,
    heardAt: null,
  };
}

/** 0〜1。音の強さを観測値に任せる割合。有音の累計に対して二乗で増える。 */
export function warmupProgress(state: Pick<DirectorState, 'heardSeconds'>): number {
  return clamp01(state.heardSeconds / WARMUP_SEC) ** 2;
}

/** 手動の画を細部引き直しや図からの復帰で上書きしない。 */
export function pauseDirector(state: DirectorState, now: number): DirectorState {
  return {
    ...state,
    pausedUntil: now + MANUAL_PAUSE,
    current: null,
    ground: null,
    sheltered: false,
    figureUntil: 0,
    top: [],
  };
}

type RandomAt = (index: number) => number;

// 範囲内でも中心に少し寄せ、境界をまたいだだけで画が変わらないようにする。
function distance(value: number, [lo, hi]: [number, number]): number {
  return 0.55 * Math.abs(value - (lo + hi) / 2) + 0.45 * Math.max(0, lo - value, value - hi);
}

function rank(state: DirectorState, pool: Recipe[], groove: number, rng: RandomAt): Candidate[] {
  return pool
    .map(({ name, director: d }, i) => {
      const recent = state.recent.indexOf(name);
      const score =
        1 -
        1.35 * distance(state.target, d.energy) -
        0.45 * distance(groove, d.groove) -
        ([0.2, 0.12, 0.07, 0.03][recent] ?? 0) +
        0.08 * Math.tanh(Math.log(d.weight ?? 1)) +
        // 毎秒の抽選で順位が揺れないよう、決定回数ごとに同点付近だけ散らす。
        0.08 * rng(state.sequence * 1024 + i);
      return { name, score };
    })
    .sort((a, b) => b.score - a.score);
}

/**
 * now は ON からの単調経過秒。rng は index 指定の純関数。
 * 小節を待つ場合、呼び出し側は実際の小節頭で再評価してから確定する。
 */
export function decide(
  state: DirectorState,
  audio: DirectorAudio,
  now: number,
  rng: RandomAt,
): Decision {
  const { room } = audio;
  const phases = state.plan?.phases;
  // 終演が延びた場合は最後の余韻を続ける。
  const phase = phases?.find((p) => now < p.toMin * 60) ?? phases?.at(-1);
  const pool = phase
    ? state.recipes.filter((r) => phase.pool.includes(r.name))
    : [...state.recipes];
  const safe = state.recipes.filter((r) => r.director.safe);
  const preferred = safe.filter((r) => state.plan?.fallback.includes(r.name));
  const fallback = preferred.length ? preferred : safe;
  const phaseGrounds = pool.filter((r) => r.director.role !== 'figure');
  // 台本の地がすべて検証で除外された場合も、退避候補で運転を続ける。
  const grounds = phaseGrounds.length ? phaseGrounds : fallback;
  const failed = room.mode === 'INPUT_ERROR';
  // イベント全体を軸に直近の音量を混ぜる。拍を拾い損ねても音量・密度は残る。
  // 高域の小さな比率は 15% で頭打ちにする。
  // 離散モードは加点だけ。変化量は range の細かな調整より小さくする。
  const modeBias = room.mode === 'PEAK' ? 0.024 : room.mode === 'GROOVE' ? 0.012 : 0;
  const energy =
    modeBias +
    0.5 * room.energy +
    0.14 * room.venueEnergy +
    0.22 * room.groove +
    0.1 * room.density +
    0.04 * clamp01(room.brightness / 0.15);
  const heard = !audio.silent && !failed;
  const heardSeconds =
    state.heardSeconds +
    (heard && state.heardAt !== null
      ? Math.min(Math.max(0, now - state.heardAt), HEARD_STEP_MAX)
      : 0);
  const w = warmupProgress({ heardSeconds });
  const instant = clamp01(ENERGY_PRIOR + (energy - ENERGY_PRIOR) * w + (phase?.energyBias ?? 0));
  // 30 秒窓にも残る曲間の落ち込みを少し丸める。無音と入力断の古い値は引き継がない。
  const target =
    state.observedAt === null
      ? instant
      : instant + (state.target - instant) * Math.exp(-(now - state.observedAt) / 20);
  const next: DirectorState = {
    ...state,
    target,
    observedAt: heard ? now : null,
    heardSeconds,
    heardAt: heard ? now : null,
    phase: phase ? (phase.title ?? String(phases!.indexOf(phase) + 1)) : '全候補',
    errorSince: failed ? (state.errorSince ?? now) : null,
    changes: state.changes.filter((t) => now - t < 3600),
  };
  const safeInPhase = grounds.filter((r) => r.director.safe);
  const learning = !state.current && room.historySeconds < 30 && safeInPhase.length > 0;
  const candidates = failed ? fallback : learning ? safeInPhase : grounds;
  const ranked = rank(next, candidates, room.groove, rng);
  const others = ranked.filter((c) => c.name !== state.current);
  next.top = others.slice(0, 3);
  const hold: Decision = { nextState: next, action: null };
  const free = HOURLY_LIMIT - next.changes.length;
  const change = (kind: Action['kind'], name: string, reason: string): Decision => {
    const timing = failed
      ? 'seconds'
      : room.breakEnded
        ? 'break'
        : audio.tempoLocked
          ? 'bar'
          : 'seconds';
    next.changes.push(now);
    next.sequence++;
    if (!failed) next.pausedUntil = 0;
    if (kind === 'details') {
      next.lastDetail = now;
    } else {
      next.current = name;
      next.since = next.lastDetail = now;
      next.recent = [name, ...state.recent.filter((n) => n !== name)].slice(0, 4);
      next.sheltered = kind === 'safe';
      if (kind === 'figure') {
        next.figureUntil =
          now +
          FIGURE_MIN +
          Math.floor(rng(next.sequence * 1024 + 1000) * (FIGURE_MAX - FIGURE_MIN));
        next.nextFigure = now + FIGURE_INTERVAL;
      } else {
        next.ground = name;
        next.figureUntil = 0;
      }
    }
    return { nextState: next, action: { kind, name, reason, timing } };
  };

  if (now < state.pausedUntil || free <= 0) return hold;
  // 入力断も AudioEngine.silent は true。正常な休符とは分けて一度だけ退避。
  if (failed) {
    if (now - next.errorSince! < ERROR_DELAY || state.sheltered || !fallback.length) return hold;
    if (safe.some((r) => r.name === state.current)) {
      next.sheltered = true;
      return hold;
    }
    return change('safe', ranked[0].name, '入力異常が継続');
  }
  if (audio.silent || free <= 1 || !ranked.length) return hold;
  const best = others[0];
  if (!state.current || state.sheltered) {
    next.sheltered = false;
    if (state.current === ranked[0].name) return hold;
    return change(
      'ground',
      ranked[0].name,
      state.sheltered ? '入力復帰' : state.pausedUntil ? '手動操作から再開' : '開始',
    );
  }
  if (state.figureUntil) {
    if (now < state.figureUntil) return hold;
    const back = ranked.find((c) => c.name === state.ground) ?? best;
    return back ? change('return', back.name, '図から地へ') : hold;
  }
  const age = now - state.since;
  if (age < MIN_GROUND || now - state.lastDetail < SETTLE) return hold;
  const current = grounds.find((r) => r.name === state.current);
  if (best && !current) return change('ground', best.name, '時間帯の変更');
  if (best && age >= MAX_GROUND) return change('ground', best.name, '最大滞在');
  if (room.breakActive) return hold;
  const alternative = grounds.find((r) => r.name === best?.name);
  // 地が外れていても、同じくらい遠い候補に 3 分ごとに替える意味はない。
  if (
    best &&
    current &&
    alternative &&
    (room.breakEnded ||
      (distance(target, current.director.energy) > 0.2 &&
        distance(target, alternative.director.energy) + 0.08 <
          distance(target, current.director.energy)))
  ) {
    return change('ground', best.name, room.breakEnded ? 'ブレイク明け' : '音の強さの変化');
  }
  // 戻りの枠を残し、合う図がないときは挿さない。
  if (free >= 3 && current && now >= state.nextFigure) {
    const figures = rank(
      next,
      pool.filter((r) => r.director.role !== 'ground' && r.name !== state.current),
      room.groove,
      rng,
    );
    if (figures[0]?.score >= 0.78) {
      next.top = figures.slice(0, 3);
      return change('figure', figures[0].name, '短い差し込み');
    }
  }
  // 原画に留まる間も細部を変える。残り 4 枠は recipe の変更や退避に回す。
  if (
    free >= 5 &&
    now - state.lastDetail >= DETAIL_INTERVAL &&
    (!best || age + SETTLE < MAX_GROUND)
  ) {
    return change('details', state.current, '細部の引き直し');
  }
  return hold;
}
