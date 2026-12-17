import { describe, expect, it } from 'vitest';
import { OPEN_ROOM } from '../audio/RoomEstimator';
import { createRngStream } from '../synth/rng';
import {
  createDirector,
  decide,
  pauseDirector,
  DETAIL_INTERVAL,
  ERROR_DELAY,
  FIGURE_INTERVAL,
  HOURLY_LIMIT,
  MANUAL_PAUSE,
  MAX_GROUND,
  MIN_GROUND,
  WARMUP_SEC,
  ENERGY_PRIOR,
  warmupProgress,
  type DirectorAudio,
  type DirectorState,
} from './core';
import type { Plan, Recipe } from './schema';

const energy: [number, number] = [0.4, 0.6];
const recipes: Recipe[] = [
  { name: 'a', director: { energy, groove: [0, 1], role: 'ground' } },
  { name: 'b', director: { energy, groove: [0, 1], role: 'ground' } },
  { name: 'c', director: { energy, groove: [0, 1], role: 'figure' } },
  { name: 'safe', director: { energy: [0, 0.2], groove: [0, 0.4], role: 'ground', safe: true } },
];
const audio: DirectorAudio = {
  silent: false,
  room: {
    ...OPEN_ROOM,
    energy: 0.6,
    venueEnergy: 0.5,
    density: 0.5,
    groove: 0.35,
    historySeconds: 90,
  },
};
const failed: DirectorAudio = { silent: true, room: { ...OPEN_ROOM, mode: 'INPUT_ERROR' } };
const fixedRng = () => 0.5;
// 立ち上がりを終えた状態を既定にし、滞在や退避の規則だけを確かめる。
const warm = (state: DirectorState): DirectorState => ({ ...state, heardSeconds: WARMUP_SEC });
function step(state = warm(createDirector(recipes)), now = 0, sound = audio) {
  return decide(state, sound, now, fixedRng);
}
const inPlay = () => step().nextState;

describe('Director の滞在・発火', () => {
  it('最低滞在まではブレイク明けで動かず、明けを小節頭より優先する', () => {
    const state = inPlay();
    const sound = { ...audio, tempoLocked: true, room: { ...audio.room, breakEnded: true } };
    expect(step(state, MIN_GROUND - 1, sound).action).toBeNull();
    expect(step(state, MIN_GROUND, sound).action).toMatchObject({
      kind: 'ground',
      name: 'b',
      timing: 'break',
    });
    expect(step(state, MAX_GROUND, { ...audio, tempoLocked: true }).action?.timing).toBe('bar');
  });

  it('最大滞在で現在と異なる地へ替え、途中で細部を引き直す', () => {
    const state = inPlay();
    expect(step(state, DETAIL_INTERVAL - 1).action).toBeNull();
    const details = step(state, DETAIL_INTERVAL);
    expect(details.action).toMatchObject({ kind: 'details', name: 'a', timing: 'seconds' });
    expect(details.nextState.since).toBe(state.since);
    expect(step(details.nextState, MAX_GROUND).action).toMatchObject({
      kind: 'ground',
      name: 'b',
      reason: '最大滞在',
    });
  });

  it('図を挿した後、60〜120秒の範囲で地に戻る', () => {
    const state = { ...inPlay(), since: FIGURE_INTERVAL - DETAIL_INTERVAL };
    const figure = step(state, FIGURE_INTERVAL);
    expect(figure.action).toMatchObject({ kind: 'figure', name: 'c' });
    const until = figure.nextState.figureUntil;
    expect(until - FIGURE_INTERVAL).toBeGreaterThanOrEqual(60);
    expect(until - FIGURE_INTERVAL).toBeLessThanOrEqual(120);
    expect(step(figure.nextState, until - 1).action).toBeNull();
    expect(step(figure.nextState, until).action).toMatchObject({ kind: 'return', name: 'a' });
  });

  it('60秒の無音中は最大滞在を超えても細部もシーンも更新しない', () => {
    let state = inPlay();
    for (let sec = MAX_GROUND; sec < MAX_GROUND + 60; sec++) {
      const tick = step(state, sec, { ...audio, silent: true });
      expect(tick.action).toBeNull();
      state = tick.nextState;
    }
    expect(state.current).toBe('a');
    expect(step(state, MAX_GROUND + 60).action?.name).toBe('b');
  });

  it('モード名が変わっても切り替えの理由にはならない', () => {
    const state = inPlay();
    for (const mode of ['OPEN', 'WARM', 'GROOVE', 'PEAK'] as const) {
      expect(
        step(state, MIN_GROUND, { ...audio, room: { ...audio.room, mode } }).action,
      ).toBeNull();
    }
  });
});

describe('Director の退避と優先順位', () => {
  it('継続する入力異常で一度だけ safe に逃がし、入力が戻れば通常運転へ戻る', () => {
    const interrupted = step(inPlay(), 50, failed);
    expect(interrupted.action).toBeNull();
    expect(step(interrupted.nextState, 50 + ERROR_DELAY - 1, failed).action).toBeNull();
    const safe = step(interrupted.nextState, 50 + ERROR_DELAY, failed);
    expect(safe.action).toMatchObject({ kind: 'safe', name: 'safe', timing: 'seconds' });
    expect(step(safe.nextState, 700, failed).action).toBeNull();
    expect(step(safe.nextState, 701, { ...audio, silent: true }).action).toBeNull();
    const recovered = step(safe.nextState, 702);
    expect(recovered.action).toMatchObject({ kind: 'ground', reason: '入力復帰' });
    expect(recovered.nextState.sheltered).toBe(false);
  });

  it('手動操作のたび5分間休止し、エラー時も手動優先にする', () => {
    const state = pauseDirector(pauseDirector(inPlay(), 5), 100);
    expect(state.current).toBeNull();
    expect(step(state, 100 + MANUAL_PAUSE - 1).action).toBeNull();
    const interrupted = step(state, 120, failed).nextState;
    expect(step(interrupted, 100 + MANUAL_PAUSE - 1, failed).action).toBeNull();
    const restart = step(state, 100 + MANUAL_PAUSE);
    expect(restart.action?.reason).toBe('手動操作から再開');
    expect(restart.nextState.pausedUntil).toBe(0);
  });

  it('直近1時間の上限には細部・図・退避を含める。通常運転で退避枠を使わない', () => {
    const state = {
      ...inPlay(),
      changes: Array.from({ length: HOURLY_LIMIT - 1 }, (_, i) => i * 60),
      errorSince: 3100,
    };
    expect(step(state, 3200).action).toBeNull();
    const safe = step(state, 3200, failed);
    expect(safe.nextState.changes).toHaveLength(HOURLY_LIMIT);
    expect(step(safe.nextState, 3210).action).toBeNull();
    expect(step(safe.nextState, 3660).action?.kind).toBe('ground');
  });

  it('直近の recipe に減点し、同じ入力・seed で同じ順位を返す', () => {
    const state = { ...warm(createDirector(recipes)), recent: ['a'] };
    expect(step(state).action?.name).toBe('b');
    const snapshot = structuredClone(state);
    const rng = createRngStream('test', 'director').at;
    expect(decide(state, audio, 300, rng)).toEqual(decide(state, audio, 300, rng));
    expect(state).toEqual(snapshot);
  });

  it('phase は経過時間で進み、終演時刻を過ぎても最後の候補を使う', () => {
    const plan: Plan = {
      id: 'sample',
      title: '実験',
      durationMin: 6,
      fallback: ['safe'],
      phases: [
        { fromMin: 0, toMin: 3, pool: ['a'], energyBias: -0.1 },
        { fromMin: 3, toMin: 6, pool: ['b'] },
      ],
    };
    const start = step(warm(createDirector(recipes, plan)));
    expect(start.action?.name).toBe('a');
    expect(step(start.nextState, 179).action).toBeNull();
    expect(step(start.nextState, 180).action).toMatchObject({ name: 'b', reason: '時間帯の変更' });
    expect(step(warm(createDirector(recipes, plan)), 900).action?.name).toBe('b');
    expect(step({ ...start.nextState, errorSince: 180 }, 195, failed).action?.name).toBe('safe');
  });
});

describe('Director の立ち上がり', () => {
  const loud: DirectorAudio = {
    silent: false,
    room: {
      ...OPEN_ROOM,
      energy: 0.9,
      venueEnergy: 0.9,
      density: 0.9,
      groove: 0.9,
      brightness: 0.15,
    },
  };
  // 1 秒ごとに観測し、最後の target を返す。
  function run(state: DirectorState, from: number, to: number, sound: DirectorAudio) {
    for (let sec = from; sec < to; sec++) state = step(state, sec, sound).nextState;
    return state;
  }

  it('開始直後は大きな room.energy でも開幕の想定に寄せる', () => {
    const early = run(createDirector(recipes), 0, 120, loud);
    expect(early.heardSeconds).toBe(119);
    expect(Math.abs(early.target - ENERGY_PRIOR)).toBeLessThan(0.02);
    expect(early.current).toBe('safe');
  });

  it('有音の累計が立ち上がり時間に達すると観測値に従う', () => {
    const state = run(createDirector(recipes), 0, WARMUP_SEC + 60, loud);
    expect(warmupProgress(state)).toBe(1);
    expect(state.target).toBeGreaterThan(0.85);
  });

  it('無音・入力異常は累計を進めず、間が空いても 1 回 5 秒までしか数えない', () => {
    let state = run(createDirector(recipes), 0, 11, loud);
    expect(state.heardSeconds).toBe(10);
    state = run(state, 11, 600, { ...loud, silent: true });
    state = run(state, 600, 700, failed);
    expect(state.heardSeconds).toBe(10);
    state = step(state, 700, loud).nextState;
    expect(state.heardSeconds).toBe(10);
    state = step(state, 1000, loud).nextState;
    expect(state.heardSeconds).toBe(15);
    expect(pauseDirector(state, 1000).heardSeconds).toBe(15);
  });
});
