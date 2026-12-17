import type { Candidate } from './core';

export interface DirectorStatus {
  enabled: boolean;
  plan: string | null;
  phase: string | null;
  currentRecipe: string | null;
  elapsedSec: number;
  paused: boolean;
  pauseRemainingSec: number;
  waitingForBar: boolean;
  sheltered: boolean;
  changesLastHour: number;
  /** 0〜1。音の強さを観測値に任せる割合。開始直後は控えめな想定に寄せる。 */
  warmup: number;
  top: Candidate[];
}
