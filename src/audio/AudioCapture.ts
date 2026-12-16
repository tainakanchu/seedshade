import { WINDOW_SIZE } from './SignalAnalysis.ts';

const ZERO_MS = 15000; // 短いデジタル休符では接続を切らない
const STABLE_MS = 30000; // 再取得直後もゼロのままならバックオフを維持
const RETRY_MAX_MS = 30000;
const OPEN_TIMEOUT_MS = 15000;
const RESUME_TIMEOUT_MS = 5000;

export interface CaptureStatus {
  phase: 'stopped' | 'starting' | 'live' | 'retrying' | 'blocked';
  attempt: number;
  retryInMs: number | null;
  reason: string | null;
  fallback: boolean;
}

function releaseStream(stream: MediaStream): void {
  for (const track of stream.getTracks()) track.stop();
}

/** 自動復帰と手動の開始・停止は同じ世代番号で排他する。 */
export class AudioCapture {
  private context: AudioContext | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private stream: MediaStream | null = null;
  private generation = 0;
  private preferred = '';
  private phase: CaptureStatus['phase'] = 'stopped';
  private attempt = 0;
  private fallback = false;
  private probing = false;
  private retryAt: number | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private zeroSince: number | null = null;
  private healthySince: number | null = null;
  private readonly onRelease: () => void;
  analyser: AnalyserNode | null = null;
  error: string | null = null;

  constructor(onRelease: () => void) {
    this.onRelease = onRelease;
  }

  get running(): boolean {
    return this.phase === 'live';
  }

  get requested(): boolean {
    return this.phase !== 'stopped' && this.phase !== 'blocked';
  }

  get status(): CaptureStatus {
    return {
      phase: this.phase,
      attempt: this.attempt,
      reason: this.error,
      fallback: this.fallback,
      retryInMs:
        this.retryAt === null ? null : Math.max(0, Math.ceil(this.retryAt - performance.now())),
    };
  }

  start(deviceId = ''): Promise<boolean> {
    this.stop();
    this.preferred = deviceId;
    if (!navigator.mediaDevices?.getUserMedia) {
      this.phase = 'blocked';
      this.error = 'ブラウザで音声を取得できません。HTTPS または localhost で開いてください。';
      return Promise.resolve(false);
    }
    navigator.mediaDevices.addEventListener?.('devicechange', this.checkPreferred);
    return this.open(deviceId);
  }

  stop(): void {
    navigator.mediaDevices?.removeEventListener?.('devicechange', this.checkPreferred);
    this.release();
    this.phase = 'stopped';
    this.attempt = 0;
    this.fallback = false;
    this.error = null;
  }

  private release(): void {
    this.generation++;
    this.probing = false;
    clearTimeout(this.timer);
    this.retryAt = this.zeroSince = this.healthySince = null;
    this.source?.disconnect();
    this.source = this.analyser = null;
    if (this.stream) releaseStream(this.stream);
    this.stream = null;
    if (this.context) void this.context.close().catch(() => undefined);
    this.context = null;
    this.onRelease();
  }

  async listDevices(): Promise<MediaDeviceInfo[]> {
    if (!navigator.mediaDevices?.enumerateDevices) return [];
    const devices = await navigator.mediaDevices.enumerateDevices();
    return devices.filter((d) => d.kind === 'audioinput');
  }

  private checkPreferred = (): void => {
    if (!this.running || !this.preferred) return;
    const id = this.generation;
    void this.listDevices()
      .then((devices) => {
        if (id !== this.generation || !devices.some((d) => d.deviceId)) return;
        const present = devices.some((d) => d.deviceId === this.preferred);
        if (present && this.fallback) void this.restorePreferred(id);
        if (!present && !this.fallback) void this.open('');
      })
      .catch(() => {
        // 一覧が読めないだけでは正常な入力を切らない。
      });
  };

  /** 戻った機器がまだ使用中でも、使用可能な既定入力は切断しない。 */
  private async restorePreferred(id: number): Promise<void> {
    if (this.probing) return;
    this.probing = true;
    try {
      const stream = await this.requestStream(this.preferred);
      const track = stream.getTracks()[0];
      if (id !== this.generation || !track || track.readyState === 'ended' || track.muted) {
        releaseStream(stream);
        return;
      }
      await this.open(this.preferred, stream);
    } catch {
      // 既定入力を使い続け、次回の一覧更新で再度確認する。
    } finally {
      if (id === this.generation) this.probing = false;
    }
  }

  private requestStream(deviceId: string): Promise<MediaStream> {
    return navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
      },
    });
  }

  private retry(reason: string): void {
    this.release();
    this.phase = 'retrying';
    this.error = reason;
    const wait = Math.min(RETRY_MAX_MS, 1000 * 2 ** Math.min(this.attempt, 5));
    this.attempt++;
    this.retryAt = performance.now() + wait;
    this.timer = setTimeout(() => void this.open(this.preferred), wait);
  }

  private async open(deviceId: string, ready?: MediaStream): Promise<boolean> {
    this.release();
    this.phase = 'starting';
    this.fallback = !!this.preferred && !deviceId;
    const id = this.generation;
    // getUserMedia と resume は未解決のまま止まることがある。世代を進め、
    // 遅れて返ったストリームは必ずここで破棄する。
    this.timer = setTimeout(() => this.retry('入力の取得がタイムアウトしました'), OPEN_TIMEOUT_MS);
    try {
      const stream = ready ?? (await this.requestStream(deviceId));
      if (id !== this.generation) {
        releaseStream(stream);
        return false;
      }
      this.stream = stream;
      clearTimeout(this.timer);
      const fail = (reason: string): void => {
        if (id === this.generation) this.retry(reason);
      };
      const track = stream.getTracks()[0];
      if (!track || track.readyState === 'ended' || track.muted) {
        fail('音声トラックが停止またはミュートされています');
        return false;
      }
      track.addEventListener?.('ended', () => fail('音声トラックが終了しました'));
      track.addEventListener?.('mute', () => fail('音声トラックがミュートされました'));

      const ctx = new AudioContext();
      this.context = ctx;
      const isRunning = () => ctx.state === 'running';
      if (!isRunning()) {
        this.timer = setTimeout(
          () => fail('音声の再開待ちです。開始ボタンを押してください'),
          RESUME_TIMEOUT_MS,
        );
        await ctx.resume();
        if (id !== this.generation) return false;
        clearTimeout(this.timer);
        if (!isRunning()) {
          fail(`AudioContext ${ctx.state}`);
          return false;
        }
      }
      ctx.addEventListener?.('statechange', () => {
        // Safari の interrupted も含む。自分で close した世代の通知は無視する。
        if (ctx.state !== 'running') fail(`AudioContext ${ctx.state}`);
      });
      const analyser = ctx.createAnalyser();
      analyser.fftSize = WINDOW_SIZE;
      analyser.smoothingTimeConstant = 0.75;
      this.source = ctx.createMediaStreamSource(stream);
      this.source.connect(analyser); // ハウリング防止のため destination には接続しない
      this.analyser = analyser;
      this.phase = 'live';
      // 取得だけ成功してゼロが戻り続けるケースでは、最初の非ゼロまで異常を保持する。
      if (this.fallback) this.pollPreferred();
      return true;
    } catch (err) {
      if (id !== this.generation) return false;
      const name = err instanceof Error ? err.name : 'Error';
      if (name === 'NotAllowedError' || name === 'SecurityError') {
        this.release();
        this.phase = 'blocked';
        this.error = 'マイクの使用を許可してから開始ボタンを押してください';
      } else if (
        deviceId &&
        (name === 'NotFoundError' || name === 'OverconstrainedError' || name === 'NotReadableError')
      ) {
        return this.open('');
      } else {
        this.retry(`音声を取得できません（${name}）`);
      }
      return false;
    }
  }

  private pollPreferred(): void {
    // devicechange が届かないブラウザでも、既定入力の使用中だけ復帰を確認する。
    this.timer = setTimeout(() => {
      this.checkPreferred();
      this.pollPreferred();
    }, RETRY_MAX_MS);
  }

  /** float の全サンプルが厳密にゼロの場合だけ故障を疑う。ノイズゲートとは独立。 */
  checkSignal(peak: number, now: number): void {
    if (!Number.isFinite(peak)) {
      this.retry('入力に非有限値を検出しました');
    } else if (peak === 0) {
      this.healthySince = null;
      this.zeroSince ??= now;
      if (now - this.zeroSince >= ZERO_MS) this.retry('デジタル無音が 15 秒続きました');
    } else {
      this.error = null;
      this.zeroSince = null;
      this.healthySince ??= now;
      if (now - this.healthySince >= STABLE_MS) this.attempt = 0;
    }
  }
}
