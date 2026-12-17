import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { analyzeWav } from './analyze-wav.ts';

function runWav(data) {
  const folder = mkdtempSync(join(tmpdir(), 'seedshade-wav-'));
  try {
    const file = join(folder, 'sample.wav');
    writeFileSync(file, data);
    const csv = [];
    analyzeWav(file, (row) => csv.push(row));
    return csv;
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

function sineWav(format, bytes) {
  const rate = 16000;
  const stride = 2 * bytes;
  const buf = Buffer.alloc(44 + 7 * rate * stride);
  buf.write('RIFF');
  buf.writeUInt32LE(buf.length - 8, 4);
  buf.write('WAVEfmt ', 8);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(format, 20);
  buf.writeUInt16LE(2, 22);
  buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate * stride, 28);
  buf.writeUInt16LE(stride, 32);
  buf.writeUInt16LE(8 * bytes, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(buf.length - 44, 40);
  // 先頭 2 秒だけ左チャネルに正弦波。その後の完全ゼロは録音上の休符。
  for (let i = 0; i < 2 * rate; i++) {
    const v = Math.sin((2 * Math.PI * 80 * i) / rate) * 0.08;
    if (format === 3) buf.writeFloatLE(v, 44 + i * stride);
    else buf.writeIntLE(Math.round(v * 2 ** (bytes * 8 - 1)), 44 + i * stride, bytes);
  }
  return buf;
}

describe('WAV のオフライン解析', () => {
  it.each([
    [1, 2],
    [1, 3],
    [3, 4],
  ])('形式 %i / %i バイトのステレオから秒単位の CSV を出す', (format, bytes) => {
    const [header, ...rows] = runWav(sineWav(format, bytes));
    expect(rows).toHaveLength(7);
    const keys = header.split(',');
    const field = (i, key) => rows[i].split(',')[keys.indexOf(key)];
    expect(Number(field(0, 'bassRatio'))).toBeGreaterThan(0.5);
    expect(field(0, 'silent')).toBe('0');
    expect(Number(field(1, 'autoGain'))).toBeGreaterThan(1);
    expect(field(1, 'venueEnergy')).toBe(field(1, 'energy'));
    expect(field(6, 'onsets')).toBe('0');
    expect(field(6, 'breakActive')).toBe('0');
    expect(field(6, 'breakEnded')).toBe('0');
    expect(field(6, 'mode')).toBe('OPEN');
    expect(field(6, 'silent')).toBe('1');
    expect(field(6, 'seconds')).toBe('7');
  });
  it('途中で切れたデータを検出する', () => {
    expect(() => runWav(sineWav(1, 2).subarray(0, 60))).toThrow('途中で切れています');
  });
});
