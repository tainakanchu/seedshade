/** node scripts/analyze-wav.ts mix.wav > room.csv （Node 24） */
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { SignalAnalysis, WINDOW_SIZE } from '../src/audio/SignalAnalysis.ts';

function readAt(fd: number, dest: Buffer, offset: number): void {
  let pos = 0;
  while (pos < dest.length) {
    const size = readSync(fd, dest, pos, dest.length - pos, offset + pos);
    if (!size) throw new Error('WAV の途中でファイルが終了しました');
    pos += size;
  }
}

function header(fd: number) {
  const size = fstatSync(fd).size;
  const buf = Buffer.alloc(40);
  readAt(fd, buf.subarray(0, 12), 0);
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('RIFF/WAVE 形式のファイルを指定してください');
  }
  let rate = 0,
    channels = 0,
    bytes = 0,
    format = 0;
  for (let pos = 12; pos + 8 <= size;) {
    readAt(fd, buf.subarray(0, 8), pos);
    const id = buf.toString('ascii', 0, 4);
    const length = buf.readUInt32LE(4);
    pos += 8;
    if (pos + length > size) throw new Error('WAV チャンクが途中で切れています');
    if (id === 'fmt ') {
      if (length < 16) throw new Error('fmt チャンクが短すぎます');
      readAt(fd, buf.subarray(0, length), pos);
      format = buf.readUInt16LE(0);
      if (format === 0xfffe && length >= 40) format = buf.readUInt16LE(24);
      channels = buf.readUInt16LE(2);
      rate = buf.readUInt32LE(4);
      bytes = buf.readUInt16LE(14) / 8;
      const supported =
        (format === 1 && [1, 2, 3, 4].includes(bytes)) || (format === 3 && [4, 8].includes(bytes));
      if (
        !supported ||
        !channels ||
        channels > 32 ||
        rate < 8000 ||
        rate > 384000 ||
        channels * bytes !== buf.readUInt16LE(12)
      ) {
        throw new Error(
          '未対応の WAV です。PCM 8/16/24/32 bit または float 32/64 bit を指定してください',
        );
      }
    } else if (id === 'data' && rate > 0) {
      if (!length || length % (bytes * channels)) throw new Error('WAV のサンプル数が不正です');
      return { offset: pos, length, rate, channels, bytes, format };
    }
    pos += length + (length & 1);
  }
  throw new Error('WAV の fmt または data チャンクがありません');
}

type Visit = (seconds: number, analysis: SignalAnalysis) => void;

function analyze(fd: number, visit: Visit): void {
  const { offset, length, rate, channels, bytes, format } = header(fd);
  const stride = channels * bytes;
  const scale = 2 ** (bytes * 8 - 1);
  // 全曲をメモリに載せない。1 秒ずつ読み、直前の窓を先頭に残す。
  const buffer = Buffer.alloc(rate * stride);
  const mono = new Float32Array(rate + WINDOW_SIZE);
  const analysis = new SignalAnalysis();
  for (let pos = 0; pos < length; pos += buffer.length) {
    const block = buffer.subarray(0, Math.min(length - pos, buffer.length));
    readAt(fd, block, offset + pos);
    const count = block.length / stride;
    for (let i = 0; i < count; i++) {
      let value = 0;
      for (let c = 0; c < channels; c++) {
        const j = i * stride + c * bytes;
        if (format === 3) value += bytes === 4 ? block.readFloatLE(j) : block.readDoubleLE(j);
        else value += bytes === 1 ? (block[j] - 128) / 128 : block.readIntLE(j, bytes) / scale;
      }
      mono[WINDOW_SIZE + i] = value / channels;
    }

    const startMs = (pos / buffer.length) * 1000;
    // 60 fps で窓の右端を進める。録音された完全ゼロは正当な休符として扱う。
    for (let frame = 0; frame < Math.ceil((60 * count) / rate); frame++) {
      const end = Math.min(count, Math.round(((frame + 1) * rate) / 60));
      if (
        !analysis.update(mono.subarray(end, end + WINDOW_SIZE), rate, startMs + (frame * 1000) / 60)
      ) {
        throw new Error('波形に非有限値が含まれています');
      }
    }
    analysis.flush();
    visit((pos + block.length) / buffer.length, analysis);
    mono.copyWithin(0, rate);
  }
}

/** ファイルごとに推定器を初期化し、最終端を含む各秒の終了時に呼び出す。 */
export function visitWav(path: string, visit: Visit): void {
  const fd = openSync(path, 'r');
  try {
    analyze(fd, visit);
  } finally {
    closeSync(fd);
  }
}

export function analyzeWav(path: string, write: (row: string) => void): void {
  write(
    'seconds,mode,silent,energy,trend,density,groove,brightness,bassRatio,historySeconds,autoGain,gainDb,gateDb,onsets,venueEnergy,breakActive,breakEnded',
  );
  visitWav(path, (seconds, analysis) => {
    const r = analysis.room.current;
    write(
      [
        Number(seconds.toFixed(3)),
        r.mode,
        Number(analysis.silent),
        ...[r.energy, r.trend, r.density, r.groove, r.brightness, r.bassRatio].map((v) =>
          v.toFixed(4),
        ),
        r.historySeconds,
        analysis.gain.toFixed(4),
        analysis.gainDb.toFixed(2),
        analysis.gateDb.toFixed(2),
        r.onsets,
        r.venueEnergy.toFixed(4),
        Number(r.breakActive),
        Number(r.breakEnded),
      ].join(','),
    );
  });
}

if (import.meta.main) {
  try {
    if (process.argv.length !== 3)
      throw new Error('使い方: node scripts/analyze-wav.ts mix.wav > room.csv');
    analyzeWav(process.argv[2], console.log);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
