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
  top: Candidate[];
}
