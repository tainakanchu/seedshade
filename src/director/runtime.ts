import type { AudioEngine } from '../audio/AudioEngine';
import type { AudioFrame } from '../audio/types';
import { varySceneDetails } from '../deck/variations';
import { getSynthControl, proposeDirectorPatch } from '../synth/control';
import { inlineCatalog } from '../synth/generators';
import { createRngStream } from '../synth/rng';
import { createDirector, decide, pauseDirector, warmupProgress, type DirectorState } from './core';
import { loadLibrary, type Library } from './library';
import { createDirectorLog, type DirectorLogEntry } from './log';
import type { DirectorStatus } from './status';

// tsc と単体テストは生成前でも実行できる。dev / build が JSON を生成してから
// Vite が静的に同梱する。会場では通信や実行中の CLI は不要。
const baked = import.meta.glob('./baked.generated.json', { eager: true, import: 'default' });
let library: Library | undefined;

const nowSec = () => performance.now() / 1000;
const IDLE_STATUS: DirectorStatus = {
  enabled: false,
  plan: null,
  phase: null,
  currentRecipe: null,
  elapsedSec: 0,
  paused: false,
  pauseRemainingSec: 0,
  waitingForBar: false,
  sheltered: false,
  changesLastHour: 0,
  warmup: 0,
  top: [],
};

export function createDirectorRuntime(engine: AudioEngine) {
  const control = getSynthControl();
  const log = createDirectorLog();
  let state: DirectorState | null = null;
  let rng = createRngStream('', 'director').at;
  let start = 0;
  let session = '';
  let lastTick = -Infinity;
  let waitingForBar = false;
  let breakPending = false;
  let wasBreakEnded = false;
  let retryAt = 0;
  let previousChanges: number[] = [];

  const elapsed = () => nowSec() - start;
  function record(
    current: DirectorState,
    entry: Pick<
      DirectorLogEntry,
      'kind' | 'recipe' | 'reason' | 'timing' | 'target' | 'candidates'
    >,
    time = elapsed(),
  ): void {
    log.append({
      ...entry,
      at: new Date().toISOString(),
      session,
      elapsedSec: Math.round(time * 100) / 100,
      plan: current.plan?.id ?? null,
      phase: current.phase,
    });
  }

  return {
    start(seed: string, planId: string | null): void {
      if (state) return;
      library ??= baked['./baked.generated.json']
        ? loadLibrary(baked['./baked.generated.json'])
        : { recipes: [], patches: new Map(), plans: [] };
      const plan = library.plans.find((p) => p.id === planId);
      if (!library.recipes.length)
        console.warn(
          'Auto Director に有効な recipe がありません。pnpm vj:bake を確認してください。',
        );
      if (planId && !plan)
        console.warn('Auto Director の台本が見つかりません。全 recipe を使います。', planId);
      rng = createRngStream(seed, 'director').at;
      start = nowSec();
      session = new Date().toISOString();
      state = createDirector(library.recipes, plan);
      state.changes = previousChanges.filter((t) => start - t < 3600).map((t) => t - start);
      lastTick = -Infinity;
      retryAt = 0;
      wasBreakEnded = engine.breakEnded;
      record(state, { kind: 'start', recipe: null, reason: '有効化' }, 0);
    },

    stop(): void {
      if (!state) return;
      record(state, { kind: 'stop', recipe: state.current, reason: '無効化' });
      previousChanges = state.changes.map((t) => start + t);
      state = null;
      breakPending = waitingForBar = false;
    },

    manual(this: void, reason: string): void {
      if (!state) return;
      const time = elapsed();
      state = pauseDirector(state, time);
      breakPending = waitingForBar = false;
      record(state, { kind: 'manual', recipe: null, reason }, time);
    },

    status(this: void): DirectorStatus {
      if (!state) return IDLE_STATUS;
      const time = elapsed();
      const pauseRemainingSec = Math.max(0, Math.ceil(state.pausedUntil - time));
      return {
        enabled: true,
        plan: state.plan?.id ?? null,
        phase: state.phase,
        currentRecipe: state.current,
        elapsedSec: Math.floor(time),
        paused: pauseRemainingSec > 0,
        pauseRemainingSec,
        waitingForBar,
        sheltered: state.sheltered,
        changesLastHour: state.changes.filter((t) => time - t < 3600).length,
        warmup: warmupProgress(state),
        top: state.top,
      };
    },

    tick(this: void, frame: AudioFrame): void {
      if (!state) return;
      const t = elapsed();
      // 解析の更新と 1 秒タイマーの位相がずれても、明けの合図は一度だけ拾う。
      const breakEnded = engine.breakEnded;
      breakPending ||= breakEnded && !wasBreakEnded;
      wasBreakEnded = breakEnded;
      const canFire = waitingForBar && (frame.gridBar || !frame.tempoLocked);
      if (!canFire && !breakPending && t - lastTick < 1) return;
      lastTick = t;
      const { room, silent } = engine.getAudioState();
      const decision = decide(
        state,
        { silent, tempoLocked: frame.tempoLocked, room: { ...room, breakEnded: breakPending } },
        t,
        rng,
      );
      breakPending = false;
      const { action, nextState } = decision;
      if (!action) {
        state = nextState;
        waitingForBar = false;
        return;
      }
      if (action.timing === 'bar' && !frame.gridBar) {
        waitingForBar = true;
        return;
      }
      waitingForBar = false;
      // 小節を待つ間の無音、ロック、手動操作をまたいで古い判断を適用しない。
      const synth = control.getState();
      if (
        !synth.currentPatch ||
        synth.transitionActive ||
        synth.nowSec < synth.timeline.lockedUntilSec ||
        t < retryAt
      )
        return;

      const base = library?.patches.get(action.name);
      if (!base) return;
      const patch =
        action.kind === 'details'
          ? varySceneDetails(
              base,
              'director-' + rng(nextState.sequence * 1024 + 1001),
              inlineCatalog,
            )
          : base;
      const result = proposeDirectorPatch(patch);
      if (!result.ok) {
        retryAt = t + 30;
        console.warn('Auto Director の遷移を見送りました', action.name, result.issues);
        record(
          state,
          { kind: 'rejected', recipe: action.name, reason: result.issues.join(' / ') },
          t,
        );
        return;
      }
      state = nextState;
      record(
        state,
        {
          kind: action.kind,
          recipe: action.name,
          reason: action.reason,
          timing: action.timing,
          target: state.target,
          candidates: state.top,
        },
        t,
      );
    },

    downloadLog: log.download,
  };
}
