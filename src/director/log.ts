import type { Action, Candidate } from './core';

const STORAGE_KEY = 'seedshade-director-log-v1';
// 20 回/時の設定で複数イベント分を保持する。記録するのは判断だけ。
const LIMIT = 1000;

export interface DirectorLogEntry {
  at: string;
  session: string;
  elapsedSec: number;
  plan: string | null;
  phase: string;
  kind: Action['kind'] | 'manual' | 'rejected' | 'start' | 'stop';
  recipe: string | null;
  reason: string;
  target?: number;
  timing?: Action['timing'];
  candidates?: Candidate[];
}

function readLog(): DirectorLogEntry[] {
  try {
    const data: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '[]');
    return Array.isArray(data) ? data.slice(-LIMIT) : [];
  } catch {
    return [];
  }
}

export function createDirectorLog() {
  let entries: DirectorLogEntry[] | undefined;
  return {
    append(entry: DirectorLogEntry): void {
      entries = [...(entries ?? readLog()), entry].slice(-LIMIT);
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(entries));
      } catch {
        // 保存容量やプライベートモードの制限時も、このページからは取得できる。
      }
    },
    download(this: void): void {
      const json = JSON.stringify({ version: 1, entries: entries ?? readLog() }, null, 2);
      const url = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = 'director-' + new Date().toISOString().replaceAll(':', '-') + '.json';
      anchor.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    },
  };
}
