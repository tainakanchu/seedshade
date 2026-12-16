import { clamp01 } from '../lib/number';
import type { AudioFrame } from './types';
import { TempoTracker, type TempoState } from './TempoTracker';
import { AudioCapture, type CaptureStatus } from './AudioCapture';
import { SignalAnalysis, SILENCE_MS, WINDOW_SIZE as FFT_SIZE } from './SignalAnalysis';
import type { RoomState } from './RoomEstimator';

export interface AudioState {
  input: CaptureStatus;
  silent: boolean;
  agc: boolean;
  autoGain: number;
  gateDb: number;
  room: Readonly<RoomState>;
}

const BIN_COUNT = FFT_SIZE / 2;

/** 補正が追いつく前のドロップにも反応するよう、上半分だけ滑らかに圧縮する。 */
function softLimit(value: number): number {
  return value <= 0.5 ? value : 1 - 0.5 / (1 + (value - 0.5) * 2);
}

/** Rolling history length for the beat detector (~43 frames ≈ 0.7 s at 60 fps). */
const BEAT_HISTORY = 43;
/** Energy must exceed this multiple of the running average to count as a beat. */
const BEAT_THRESHOLD = 1.35;
/** Absolute floor so silence/noise never triggers beats. */
const BEAT_FLOOR = 0.02;
/** Minimum gap between beats, in milliseconds. */
const BEAT_REFRACTORY_MS = 150;
/** Per-frame multiplicative decay of the beat envelope. */
const BEAT_DECAY = 0.92;

/** Frequency band edges in Hz. */
const BASS_RANGE: [number, number] = [20, 250];
const MID_RANGE: [number, number] = [250, 2000];
const TREBLE_RANGE: [number, number] = [2000, 16000];

/**
 * Cache window for {@link AudioEngine.getFrame}. Within this many ms of the
 * last compute, the cached frame is returned instead of recomputing — so the
 * 60 fps Renderer is the effective single writer of smoothing/tempo state and
 * the ControlPanel's lower-rate polling can't double-run it.
 */
const FRAME_CACHE_MS = 5;

/**
 * Framework-free audio capture + analysis.
 *
 * Captures a microphone / line-in / loopback device and exposes a per-frame
 * {@link AudioFrame} via {@link getFrame}. Never connects to the audio
 * destination, so it produces no feedback.
 */
export class AudioEngine {
  private readonly signal = new SignalAnalysis();
  private readonly capture = new AudioCapture(() => {
    this.signal.interrupt();
    this.resetAnalysis();
    this.frameValid = false;
  });
  agc = false;
  private sampleRate = 0;
  private readonly spectrumDb = new Float32Array(BIN_COUNT);
  private readonly freq: Uint8Array<ArrayBuffer> = new Uint8Array(BIN_COUNT);
  private readonly wave: Uint8Array<ArrayBuffer> = new Uint8Array(FFT_SIZE);
  private readonly waveFloat: Float32Array<ArrayBuffer> = new Float32Array(FFT_SIZE);

  /** Bin index ranges for each band, computed once the context exists. */
  private bassBins: [number, number] = [0, 0];
  private midBins: [number, number] = [0, 0];
  private trebleBins: [number, number] = [0, 0];

  /** Smoothed band/level values for visual stability. */
  private smoothLevel = 0;
  private smoothBass = 0;
  private smoothMid = 0;
  private smoothTreble = 0;

  private bassHistory: number[] = [];
  private beatIntensity = 0;
  private lastBeatTime = 0;

  /** Previous raw bass energy, for the tempo onset (half-wave rectified diff). */
  private prevRawBass = 0;

  /** Tempo detection + freewheeling beat grid (single instance, fed each frame). */
  private readonly tempo = new TempoTracker();
  /** Reusable scratch for the tracker's per-frame output (no allocation). */
  private readonly tempoState: TempoState = {
    bpm: 0,
    beatPhase: 0,
    barPhase: 0,
    beatInBar: 0,
    barCount: 0,
    gridBeat: false,
    gridBar: false,
    gridPulse: 0,
    barPulse: 0,
    tempoConfidence: 0,
    tempoLocked: false,
    tempoMode: 'auto',
  };

  /** Cached frame returned by {@link getFrame}/{@link peekFrame}. */
  private readonly frame: AudioFrame = AudioEngine.makeSilentFrame(this.freq, this.wave);
  /** Wall-clock time of the last actual compute (cache invalidation). */
  private lastComputeMs = -Infinity;
  /** Whether {@link frame} has ever been computed (vs. the initial silent state). */
  private frameValid = false;

  get running(): boolean {
    return this.capture.running;
  }

  get requested(): boolean {
    return this.capture.requested;
  }

  get error(): string | null {
    return this.capture.error;
  }

  get silent(): boolean {
    // 描画タブが休止中でも Deck の秒タイマーは動きうる。古い有音判定は使わない。
    return (
      !this.running || this.signal.silent || performance.now() - this.lastComputeMs >= SILENCE_MS
    );
  }

  get breakEnded(): boolean {
    return this.signal.room.current.breakEnded;
  }

  /** control / UI はこのスナップショットを読むだけで解析時計を進めない。 */
  getAudioState(): AudioState {
    const input = this.capture.status;
    const room = this.signal.room.current;
    const failed = input.reason !== null;
    return {
      input,
      silent: this.silent,
      agc: this.agc,
      autoGain: this.agc ? this.signal.gain : 1,
      gateDb: this.signal.gateDb,
      room: failed ? { ...room, mode: 'INPUT_ERROR' } : room,
    };
  }

  start(deviceId?: string): Promise<boolean> {
    return this.capture.start(deviceId);
  }

  listDevices(): Promise<MediaDeviceInfo[]> {
    return this.capture.listDevices();
  }

  stop(): void {
    this.capture.stop();
  }

  /**
   * Produce the analysis frame for the current render tick.
   *
   * Cached: if called again within {@link FRAME_CACHE_MS} of the last compute,
   * returns the cached frame untouched so the smoothing / beat / tempo state is
   * advanced exactly once per render tick (the 60 fps Renderer is the effective
   * single writer). Returns a silent frame when not running so scenes can render
   * an idle state — but the tempo grid still ticks so it freewheels.
   */
  getFrame(gain: number): AudioFrame {
    const now = performance.now();
    if (this.frameValid && now - this.lastComputeMs < FRAME_CACHE_MS) {
      return this.frame;
    }
    this.lastComputeMs = now;
    this.frameValid = true;

    const f = this.frame;

    const analyser = this.capture.analyser;
    if (analyser) {
      const rate = analyser.context.sampleRate;
      if (rate !== this.sampleRate) {
        this.sampleRate = rate;
        this.computeBandBins(rate);
      }
      analyser.getFloatTimeDomainData(this.waveFloat);
      this.signal.update(this.waveFloat, rate, now);
      this.capture.checkSignal(this.signal.wave.peak, now);
    }

    if (!analyser || !this.running) {
      this.freq.fill(0);
      this.wave.fill(128);
      this.waveFloat.fill(0);
      this.smoothLevel = 0;
      this.smoothBass = 0;
      this.smoothMid = 0;
      this.smoothTreble = 0;
      this.beatIntensity = 0;
      this.prevRawBass = 0;
      f.level = 0;
      f.levelRaw = 0;
      f.peak = 0;
      f.bass = 0;
      f.mid = 0;
      f.treble = 0;
      f.beat = false;
      f.beatIntensity = 0;
      f.running = false;
      // Silence still ticks the grid: keeps the beat freewheeling through
      // breaks and lets manual tap-tempo run with audio stopped.
      this.tempo.update(0, 0, now);
      this.mergeTempo(f);
      return f;
    }

    const { wave, audible } = this.signal;
    if (audible) {
      analyser.getByteFrequencyData(this.freq);
      analyser.getByteTimeDomainData(this.wave);
      if (this.agc) analyser.getFloatFrequencyData(this.spectrumDb);
    } else {
      this.freq.fill(0);
      this.wave.fill(128);
    }
    const rms = Math.sqrt(wave.power);
    const rawBass = this.bandAverage(this.bassBins);
    const bass = this.agc ? this.correctedBand(this.bassBins) : rawBass;
    const mid = this.agc ? this.correctedBand(this.midBins) : this.bandAverage(this.midBins);
    const treble = this.agc
      ? this.correctedBand(this.trebleBins)
      : this.bandAverage(this.trebleBins);

    this.smoothLevel += (rms - this.smoothLevel) * 0.3;
    this.smoothBass += (bass - this.smoothBass) * 0.4;
    this.smoothMid += (mid - this.smoothMid) * 0.4;
    this.smoothTreble += (treble - this.smoothTreble) * 0.4;
    const limit = this.agc ? softLimit : clamp01;
    const autoGain = this.agc ? this.signal.gain : 1;
    f.level = audible ? limit(this.smoothLevel * autoGain * gain) : 0;
    f.levelRaw = this.smoothLevel;
    f.peak = wave.peak;
    f.bass = limit(this.smoothBass * gain);
    f.mid = limit(this.smoothMid * gain);
    f.treble = limit(this.smoothTreble * gain);
    f.beat = this.detectBeat(rawBass, now);
    f.beatIntensity = this.beatIntensity;
    f.running = true;

    // Onset = half-wave-rectified bass-energy increase (raw, pre-gain/smooth).
    const onset = Math.max(0, rawBass - this.prevRawBass);
    this.prevRawBass = rawBass;
    // 小音量 BGM でもテンポ検出の下限に届くようにする。手動トリムは絵だけに効かせる。
    this.tempo.update(onset, audible ? clamp01(rms * autoGain) : 0, now);
    this.mergeTempo(f);

    return f;
  }

  /**
   * Return the most recent frame without computing a new one. Returns the
   * silent frame if nothing has been computed yet. Used by the UI/App polling
   * so only the Renderer drives the analysis state.
   */
  peekFrame(): AudioFrame {
    return this.frame;
  }

  /** Build a fresh silent frame, sharing the engine's freq/wave buffers. */
  private static makeSilentFrame(
    freq: Uint8Array<ArrayBuffer>,
    wave: Uint8Array<ArrayBuffer>,
  ): AudioFrame {
    return {
      freq,
      wave,
      level: 0,
      levelRaw: 0,
      peak: 0,
      bass: 0,
      mid: 0,
      treble: 0,
      beat: false,
      beatIntensity: 0,
      running: false,
      bpm: 0,
      beatPhase: 0,
      barPhase: 0,
      beatInBar: 0,
      barCount: 0,
      gridBeat: false,
      gridBar: false,
      gridPulse: 0,
      barPulse: 0,
      tempoConfidence: 0,
      tempoLocked: false,
      tempoMode: 'auto',
    };
  }

  /** Copy the tracker's latest output into the frame (no allocation). */
  private mergeTempo(f: AudioFrame): void {
    const s = this.tempoState;
    this.tempo.writeState(s);
    f.bpm = s.bpm;
    f.beatPhase = s.beatPhase;
    f.barPhase = s.barPhase;
    f.beatInBar = s.beatInBar;
    f.barCount = s.barCount;
    f.gridBeat = s.gridBeat;
    f.gridBar = s.gridBar;
    f.gridPulse = s.gridPulse;
    f.barPulse = s.barPulse;
    f.tempoConfidence = s.tempoConfidence;
    f.tempoLocked = s.tempoLocked;
    f.tempoMode = s.tempoMode;
  }

  /** Latest TempoTracker snapshot (copy). Updated when a frame is computed. */
  getTempoState(): TempoState {
    return { ...this.tempoState };
  }

  /** Register a tap-tempo press (delegates to the tracker). */
  tapTempo(): void {
    this.tempo.tap(performance.now());
  }

  /** Multiply the tempo grid by 2 or 0.5 (delegates to the tracker). */
  tempoMultiply(f: 2 | 0.5): void {
    this.tempo.multiply(f);
  }

  /** Return tempo handling to automatic detection (delegates to the tracker). */
  tempoAuto(): void {
    this.tempo.setAuto();
  }

  /** Average of normalised (0..1) frequency magnitudes across a bin range. */
  private bandAverage([lo, hi]: [number, number]): number {
    let sum = 0;
    let count = 0;
    for (let i = lo; i < hi; i++) {
      sum += this.freq[i] / 255;
      count++;
    }
    return count > 0 ? sum / count : 0;
  }

  /** 周波数ビンは対数表示。線形倍率を掛けると小音量時に全帯域が飽和するので、
   * クリップ前の dB に補正を加算し、-80〜0 dB を表示範囲にする。 */
  private correctedBand([lo, hi]: [number, number]): number {
    if (!this.signal.audible || hi <= lo) return 0;
    let sum = 0;
    for (let i = lo; i < hi; i++) {
      const db = this.spectrumDb[i];
      if (Number.isFinite(db)) sum += clamp01((db + this.signal.gainDb + 80) / 80);
    }
    return sum / (hi - lo);
  }

  /**
   * Energy-history beat detector keyed off raw bass energy.
   * Decays the envelope every frame and triggers when a refractory period has
   * elapsed and energy exceeds the threshold relative to recent history.
   */
  private detectBeat(rawBass: number, now: number): boolean {
    this.beatIntensity *= BEAT_DECAY;

    const history = this.bassHistory;
    const avg = history.length > 0 ? history.reduce((a, b) => a + b, 0) / history.length : 0;

    history.push(rawBass);
    if (history.length > BEAT_HISTORY) history.shift();

    const elapsed = now - this.lastBeatTime;

    let beat = false;
    if (
      elapsed >= BEAT_REFRACTORY_MS &&
      rawBass > BEAT_FLOOR &&
      avg > 0 &&
      rawBass > avg * BEAT_THRESHOLD
    ) {
      beat = true;
      this.lastBeatTime = now;
      const ratio = rawBass / (avg || rawBass);
      // Map the over-threshold ratio into a punchy 0..1 envelope value.
      this.beatIntensity = Math.min(1, (ratio - 1) * 1.2 + 0.4);
    }

    return beat;
  }

  /** Translate a Hz value into the matching FFT bin index. */
  private hzToBin(hz: number, sampleRate: number): number {
    const nyquist = sampleRate / 2;
    const bin = Math.round((hz / nyquist) * BIN_COUNT);
    return Math.max(0, Math.min(BIN_COUNT, bin));
  }

  private computeBandBins(sampleRate: number): void {
    this.bassBins = [
      this.hzToBin(BASS_RANGE[0], sampleRate),
      this.hzToBin(BASS_RANGE[1], sampleRate),
    ];
    this.midBins = [this.hzToBin(MID_RANGE[0], sampleRate), this.hzToBin(MID_RANGE[1], sampleRate)];
    this.trebleBins = [
      this.hzToBin(TREBLE_RANGE[0], sampleRate),
      this.hzToBin(TREBLE_RANGE[1], sampleRate),
    ];
  }

  private resetAnalysis(): void {
    this.smoothLevel = 0;
    this.smoothBass = 0;
    this.smoothMid = 0;
    this.smoothTreble = 0;
    this.bassHistory = [];
    this.beatIntensity = 0;
    this.lastBeatTime = 0;
    this.prevRawBass = 0;
    // Intentionally NOT resetting the TempoTracker: the grid should keep
    // freewheeling (and any manual tap tempo persist) across start/stop.
  }
}
