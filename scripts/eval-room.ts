/** node scripts/eval-room.ts <corpus> （Node 24、実曲がある環境でのみ実行） */
import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { visitWav } from './analyze-wav.ts';
import type { RoomState } from '../src/audio/RoomEstimator.ts';

const dance = ['House', 'Trance', 'DnB', 'Hardcore'];
const quiet = ['Ambient', 'Jazz', 'R&B'];
const onsetGenres = ['House', 'Trance', 'Hardcore'];
// イントロや休符を含む全曲平均なので、5 拍に 1 拍程度の欠落・余分な打音までを「概ね」とする。
const ONSET_TOLERANCE = 0.2;
const SETTLE = 120;
const AFTER_SILENCE = 30; // 無音明けの「即」を短期窓 1 個分とする

interface Track {
  genre: string;
  file: string;
  bpm: number;
}

interface Marker {
  t: number;
  label: string;
}

function check(ok: boolean, name: string) {
  console.log(ok ? 'PASS' : 'FAIL', name);
  if (!ok) process.exitCode = 1;
}

function mean(values: number[]): number {
  return values.reduce((a, b) => a + b, 0) / values.length;
}

function evaluateGenre(root: string) {
  const tracks: Track[] = JSON.parse(readFileSync(join(root, 'genre', 'manifest.json'), 'utf8'));
  const rows = tracks.map(({ genre, file, bpm }) => {
    let duration = 0;
    let groove = 0;
    let count = 0;
    // manifest 内の絶対パスに依存せず、指定した genre 直下だけを読む。
    visitWav(join(root, 'genre', basename(file)), (end, { room }) => {
      groove += room.current.groove * (end - duration);
      count += room.current.onsets;
      duration = end;
    });
    return { genre, file: basename(file), bpm, groove: groove / duration, rate: count / duration };
  });
  const averages = new Map<string, number>();
  console.log('genre  曲数  平均groove  打音/秒');
  for (const genre of new Set(rows.map((r) => r.genre))) {
    const group = rows.filter((r) => r.genre === genre);
    const avg = mean(group.map((r) => r.groove));
    averages.set(genre, avg);
    console.log(genre, group.length, avg.toFixed(3), mean(group.map((r) => r.rate)).toFixed(3));
  }
  const groupMean = (genres: string[]) => mean(genres.map((g) => averages.get(g) ?? NaN));
  const a = groupMean(dance);
  const b = groupMean(quiet);
  check(a - b >= 0.3, `groove 差 ${a.toFixed(3)} − ${b.toFixed(3)} = ${(a - b).toFixed(3)}`);
  console.log('曲名  BPM  打音/秒  最も近い倍率  相対誤差');
  for (const { genre, file, bpm, rate } of rows) {
    if (!onsetGenres.includes(genre)) continue;
    const error = (factor: number) => Math.abs(rate / ((factor * bpm) / 60) - 1);
    const factor = [1, 0.5, 2].sort((x, y) => error(x) - error(y))[0];
    check(
      error(factor) <= ONSET_TOLERANCE,
      `${file} ${bpm} ${rate.toFixed(3)} ×${factor} ${(100 * error(factor)).toFixed(1)}%`,
    );
  }
}

interface Row extends RoomState {
  start: number;
  end: number;
  silent: boolean;
  changed: boolean;
}

// 区間端が秒の途中にあれば、重なった時間だけを加算する。
function section(rows: Row[], from: number, to: number) {
  const selected = rows.filter((r) => r.end > from && r.start < to);
  const sum = (measure: (r: Row) => number) =>
    selected.reduce(
      (total, r) => total + measure(r) * (Math.min(r.end, to) - Math.max(r.start, from)),
      0,
    );
  return {
    seconds: to - from,
    peak: sum((r) => Number(r.mode === 'PEAK')),
    groove: sum((r) => Number(r.mode === 'GROOVE')),
    silent: sum((r) => Number(r.silent)),
    transitions: selected.filter((r) => r.start >= from && r.changed).length,
    energy: sum((r) => r.energy) / (to - from),
    venue: sum((r) => r.venueEnergy) / (to - from),
  };
}

function evaluateEvent(root: string, file: string) {
  const timeline: Marker[] = JSON.parse(readFileSync(join(root, 'event', 'timeline.json'), 'utf8'));
  // 同じラベルの連続曲を 1 区間とし、2 分の猶予を曲ごとに取り直さない。
  const markers = timeline.filter((v, i) => v.label !== timeline[i - 1]?.label);
  const rows: Row[] = [];
  let duration = 0;
  visitWav(join(root, 'event', file), (end, { room, silent }) => {
    const previous = rows.at(-1);
    const changed = previous !== undefined && previous.mode !== room.current.mode;
    rows.push({ start: duration, end, ...room.current, silent, changed });
    duration = end;
  });
  console.log(file, `${(duration / 60).toFixed(2)} 分`);
  let peak = 0;
  for (const [i, { t, label }] of markers.entries()) {
    const end = markers[i + 1]?.t ?? duration;
    const full = section(rows, t, end);
    const energy = `energy ${full.energy.toFixed(3)} / venue ${full.venue.toFixed(3)}`;
    if (dance.includes(label)) {
      const after = section(rows, t + SETTLE, end);
      const pct = (100 * (after.groove + after.peak)) / after.seconds;
      check(
        pct >= 60,
        `${label} 120 秒以降 GROOVE+PEAK ${pct.toFixed(1)}%  全区間 PEAK ${full.peak.toFixed(1)} 秒  ${energy}`,
      );
      if (label !== 'House') peak += full.peak;
    } else if (quiet.includes(label)) {
      const pct = (100 * full.groove) / full.seconds;
      check(
        full.peak === 0 && pct <= 20,
        `${label} PEAK ${full.peak.toFixed(1)} 秒  GROOVE ${pct.toFixed(1)}%  ${energy}`,
      );
    } else if (label === 'SILENCE') {
      const after = section(rows, end, end + AFTER_SILENCE);
      check(
        full.transitions <= 1 && after.peak === 0,
        `無音中 ${full.transitions} 遷移  silent ${full.silent.toFixed(1)} 秒  明け ${AFTER_SILENCE} 秒の PEAK ${after.peak.toFixed(1)} 秒`,
      );
    }
  }
  check(peak >= 180, `Trance/DnB/Hardcore の PEAK 計 ${peak.toFixed(1)} 秒`);
  const total = section(rows, 0, duration);
  check(total.transitions <= 40, `全モード遷移 ${total.transitions} 回`);
}

const root = process.argv[2] ?? process.env.AUDIO_CORPUS;
if (!root) throw new Error('使い方: node scripts/eval-room.ts <corpus>');
evaluateGenre(root);
evaluateEvent(root, 'event-clean.wav');
evaluateEvent(root, 'event-mic.wav');
