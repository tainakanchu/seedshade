import { afterEach, describe, expect, it, vi } from 'vitest';
import { audioEnergy } from '../synth/motion';
import { AudioEngine } from './AudioEngine';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function capture() {
  const stop = vi.fn();
  const stream = { getTracks: () => [{ stop }] } as unknown as MediaStream;
  return { stream, stop };
}

class FakeAudioContext {
  state = 'running';
  sampleRate = 48000;
  close = vi.fn().mockResolvedValue(undefined);
  resume = vi.fn().mockResolvedValue(undefined);
  createAnalyser = vi.fn(() => ({}));
  createMediaStreamSource = vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() }));
}

afterEach(() => vi.unstubAllGlobals());

describe('AudioEngine startup ownership', () => {
  it('releases capture resolved after stop', async () => {
    const { stream, stop } = capture();
    const pending = deferred<MediaStream>();
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: () => pending.promise } });
    vi.stubGlobal('AudioContext', FakeAudioContext);
    const engine = new AudioEngine();

    const started = engine.start();
    engine.stop();
    pending.resolve(stream);

    expect(await started).toBe(false);
    expect(engine.running).toBe(false);
    expect(stop).toHaveBeenCalledOnce();
  });

  it('closes the context and stops tracks while resume is pending', async () => {
    const { stream, stop } = capture();
    const pending = deferred<void>();
    const context = new FakeAudioContext();
    context.state = 'suspended';
    context.resume.mockReturnValue(pending.promise);
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: async () => stream } });
    vi.stubGlobal('AudioContext', function () {
      return context;
    });
    const engine = new AudioEngine();

    const started = engine.start();
    await Promise.resolve();
    expect(context.resume).toHaveBeenCalledOnce();
    engine.stop();
    expect(stop).toHaveBeenCalledOnce();
    expect(context.close).toHaveBeenCalledOnce();
    pending.resolve(undefined);

    expect(await started).toBe(false);
    expect(engine.running).toBe(false);
    expect(context.createAnalyser).not.toHaveBeenCalled();
  });

  it.each(['constructor', 'resume', 'analyser'] as const)(
    'releases partially acquired resources when %s fails',
    async (failure) => {
      const { stream, stop } = capture();
      const context = new FakeAudioContext();
      context.state = 'suspended';
      if (failure === 'resume') context.resume.mockRejectedValue(new Error('resume failed'));
      if (failure === 'analyser')
        context.createAnalyser.mockImplementation(() => {
          throw new Error('analyser failed');
        });
      vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: async () => stream } });
      vi.stubGlobal('AudioContext', function () {
        if (failure === 'constructor') throw new Error('constructor failed');
        return context;
      });
      const engine = new AudioEngine();

      expect(await engine.start()).toBe(false);
      expect(engine.running).toBe(false);
      expect(engine.error).not.toBeNull();
      expect(stop).toHaveBeenCalledOnce();
      expect(context.close).toHaveBeenCalledTimes(failure === 'constructor' ? 0 : 1);
      engine.stop();
    },
  );

  it.each(['resolve', 'reject'] as const)(
    'keeps a newer start running when an older capture %ss',
    async (outcome) => {
      const older = capture();
      const newer = capture();
      const pending = deferred<MediaStream>();
      const getUserMedia = vi
        .fn()
        .mockReturnValueOnce(pending.promise)
        .mockResolvedValueOnce(newer.stream);
      vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
      vi.stubGlobal('AudioContext', FakeAudioContext);
      const engine = new AudioEngine();

      const started = engine.start();
      expect(await engine.start()).toBe(true);
      if (outcome === 'resolve') pending.resolve(older.stream);
      else pending.reject(new Error('capture failed'));

      expect(await started).toBe(false);
      expect(engine.running).toBe(true);
      expect(engine.error).toBeNull();
      expect(older.stop).toHaveBeenCalledTimes(outcome === 'resolve' ? 1 : 0);
      expect(newer.stop).not.toHaveBeenCalled();
      engine.stop();
      expect(newer.stop).toHaveBeenCalledOnce();
    },
  );
});

/** 実デバイスを使わず接続・通知・波形を別々に操作する。 */
function simulate() {
  vi.useFakeTimers();
  const tracks: (EventTarget & { stop: ReturnType<typeof vi.fn> })[] = [];
  const contexts: Context[] = [];
  const devices = ['default', 'mic'];
  const input = { amplitude: 0.1 };
  class Context extends EventTarget {
    sampleRate = 48000;
    state = 'running';
    constructor() {
      super();
      contexts.push(this);
    }
    close = vi.fn().mockResolvedValue(undefined);
    createMediaStreamSource = () => ({ connect: vi.fn(), disconnect: vi.fn() });
    createAnalyser = () => ({
      context: this,
      getFloatTimeDomainData(wave: Float32Array) {
        for (let i = 0; i < wave.length; i++) wave[i] = (i % 2 ? 1 : -1) * input.amplitude;
      },
      getByteTimeDomainData(wave: Uint8Array) {
        wave.fill(128);
      },
      getByteFrequencyData(freq: Uint8Array) {
        freq.fill(110);
      },
      getFloatFrequencyData(freq: Float32Array) {
        freq.fill(-50);
      },
    });
  }
  const getUserMedia = vi.fn(async (arg: { audio: MediaTrackConstraints }) => {
    const target = (arg.audio.deviceId as { exact: string } | undefined)?.exact;
    if (target && !devices.includes(target))
      throw new DOMException('missing', 'OverconstrainedError');
    const track = Object.assign(new EventTarget(), { stop: vi.fn() });
    tracks.push(track);
    return { getTracks: () => [track] };
  });
  const media = Object.assign(new EventTarget(), {
    getUserMedia,
    enumerateDevices: async () => devices.map((deviceId) => ({ deviceId, kind: 'audioinput' })),
  });
  vi.stubGlobal('navigator', { mediaDevices: media });
  vi.stubGlobal('AudioContext', Context);
  return { engine: new AudioEngine(), media, input, devices, tracks, contexts, getUserMedia };
}

describe('入力の監視と自己復帰', () => {
  afterEach(() => vi.useRealTimers());

  it.each(['ended', 'mute', 'interrupted', 'suspended'])(
    '%s から再接続し、古い世代の通知を無視する',
    async (event) => {
      const { engine, tracks, contexts, getUserMedia } = simulate();
      expect(await engine.start('mic')).toBe(true);
      if (event === 'ended' || event === 'mute') tracks[0].dispatchEvent(new Event(event));
      else {
        contexts[0].state = event;
        contexts[0].dispatchEvent(new Event('statechange'));
      }
      expect(engine.getAudioState()).toMatchObject({
        input: { phase: 'retrying', attempt: 1, retryInMs: 1000 },
        silent: true,
        room: { mode: 'INPUT_ERROR' },
      });
      expect(tracks[0].stop).toHaveBeenCalledOnce();
      expect(contexts[0].close).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1000);
      expect(getUserMedia).toHaveBeenLastCalledWith({
        audio: expect.objectContaining({ deviceId: { exact: 'mic' } }),
      });
      tracks[0].dispatchEvent(new Event('ended'));
      expect(engine.running).toBe(true);
      tracks[1].dispatchEvent(new Event('mute'));
      expect(engine.getAudioState().input.retryInMs).toBe(2000);
      engine.stop();
      await vi.advanceTimersByTimeAsync(60000);
      expect(getUserMedia).toHaveBeenCalledTimes(2);
      expect(engine.getAudioState().input.phase).toBe('stopped');
    },
  );

  it('故障の連続時は最大 30 秒まで間隔を延ばし、安定すると 1 秒に戻す', async () => {
    const { engine, tracks } = simulate();
    await engine.start();
    for (const delay of [1, 2, 4, 8, 16, 30, 30]) {
      tracks.at(-1)!.dispatchEvent(new Event('ended'));
      expect(engine.getAudioState().input.retryInMs).toBe(delay * 1000);
      await vi.advanceTimersByTimeAsync(delay * 1000);
    }
    engine.getFrame(1);
    vi.advanceTimersByTime(31000);
    engine.getFrame(1);
    tracks.at(-1)!.dispatchEvent(new Event('ended'));
    expect(engine.getAudioState().input.retryInMs).toBe(1000);
    engine.stop();
  });

  it('小さなノイズは静かな会場とし、完全ゼロが 15 秒続けば再取得する', async () => {
    const { engine, input, tracks } = simulate();
    await engine.start();
    engine.agc = true;
    input.amplitude = 0.00000001;
    for (let i = 0; i < 35; i++) {
      vi.advanceTimersByTime(1000);
      const frame = engine.getFrame(4);
      expect(frame.level).toBe(0);
      expect(frame.bass).toBe(0);
      expect(frame.peak).toBeGreaterThan(0);
    }
    expect(engine.getAudioState()).toMatchObject({
      silent: true,
      autoGain: 1,
      input: { phase: 'live' },
    });
    input.amplitude = 0;
    vi.advanceTimersByTime(10);
    engine.getFrame(1);
    vi.advanceTimersByTime(14999);
    expect(engine.getFrame(1).running).toBe(true);
    vi.advanceTimersByTime(10);
    expect(engine.getFrame(1).running).toBe(false);
    expect(tracks[0].stop).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1000);
    input.amplitude = NaN;
    expect(engine.getFrame(1)).toMatchObject({ peak: 0, level: 0, running: false });
    expect(engine.getAudioState().room.mode).toBe('INPUT_ERROR');
    engine.stop();
  });

  it('起動時の選択入力消失、復帰、再度の抜き差しでも選択を忘れない', async () => {
    const { engine, media, devices, tracks, getUserMedia } = simulate();
    devices.pop();
    expect(await engine.start('mic')).toBe(true);
    expect(engine.getAudioState().input.fallback).toBe(true);
    expect(getUserMedia.mock.calls[1][0].audio.deviceId).toBeUndefined();
    devices.push('mic');
    media.dispatchEvent(new Event('devicechange'));
    await vi.advanceTimersByTimeAsync(0);
    expect(tracks[0].stop).toHaveBeenCalledOnce();
    expect(engine.getAudioState().input.fallback).toBe(false);
    expect(getUserMedia.mock.calls[2][0].audio.deviceId).toEqual({ exact: 'mic' });
    devices.pop();
    media.dispatchEvent(new Event('devicechange'));
    await vi.advanceTimersByTimeAsync(0);
    expect(engine.getAudioState().input.fallback).toBe(true);
    devices.push('mic');
    await vi.advanceTimersByTimeAsync(30000);
    expect(engine.getAudioState().input.fallback).toBe(false);
    engine.stop();
    media.dispatchEvent(new Event('devicechange'));
    await vi.advanceTimersByTimeAsync(60000);
    expect(getUserMedia).toHaveBeenCalledTimes(5);
  });

  it('再接続先が使用中の間は既定デバイスを切断しない', async () => {
    const { engine, devices, getUserMedia, tracks } = simulate();
    devices.pop();
    await engine.start('mic');
    devices.push('mic');
    getUserMedia.mockRejectedValueOnce(new DOMException('busy', 'NotReadableError'));
    await vi.advanceTimersByTimeAsync(30000);
    expect(engine.getAudioState().input.fallback).toBe(true);
    expect(tracks[0].stop).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(30000);
    expect(engine.getAudioState().input.fallback).toBe(false);
    expect(tracks[0].stop).toHaveBeenCalledOnce();
    engine.stop();
  });

  it('取得タイムアウト後に返ったストリームは停止し、後続の入力を維持する', async () => {
    const { engine, getUserMedia } = simulate();
    const pending = deferred<Awaited<ReturnType<typeof getUserMedia>>>();
    getUserMedia.mockReturnValueOnce(pending.promise);
    const start = engine.start();
    await vi.advanceTimersByTimeAsync(16000);
    expect(engine.running).toBe(true);
    const track = Object.assign(new EventTarget(), { stop: vi.fn() });
    pending.resolve({ getTracks: () => [track] });
    expect(await start).toBe(false);
    expect(track.stop).toHaveBeenCalledOnce();
    expect(engine.running).toBe(true);
    engine.stop();
  });

  it('マイクの許可拒否は再要求せず、操作を待つ', async () => {
    const { engine, getUserMedia } = simulate();
    getUserMedia.mockRejectedValueOnce(new DOMException('denied', 'NotAllowedError'));
    expect(await engine.start()).toBe(false);
    expect(engine.getAudioState().input.phase).toBe('blocked');
    await vi.advanceTimersByTimeAsync(60000);
    expect(getUserMedia).toHaveBeenCalledOnce();
    expect(await engine.start()).toBe(true);
    engine.stop();
  });

  it('約 34 dB の音量差に追従し、補正後の無音では動きのエネルギーが 0 に戻る', async () => {
    const { engine, input } = simulate();
    engine.agc = true;
    await engine.start();
    const play = (amp: number, seconds: number) => {
      input.amplitude = amp;
      for (let i = 0; i < seconds * 10; i++) {
        vi.advanceTimersByTime(100);
        engine.getFrame(1.5);
      }
      return engine.peekFrame();
    };
    const small = play(0.01, 240).level;
    expect(small).toBeGreaterThan(0.1);
    expect(audioEnergy(play(0.0001, 5))).toBe(0);
    const drop = play(0.5, 1).level;
    expect(drop).toBeGreaterThan(small * 3);
    expect(drop).toBeLessThan(1);
    const loud = play(0.5, 100);
    expect(loud.level).toBeCloseTo(0.15, 2);
    expect(audioEnergy(loud)).toBeLessThan(1);
    engine.stop();
  });

  it('手動トリムと AGC が変わっても生のメーターと会場評価は変わらない', async () => {
    const { engine, input } = simulate();
    input.amplitude = 0.02;
    await engine.start();
    for (let i = 0; i < 120; i++) {
      vi.advanceTimersByTime(1000);
      engine.getFrame(1);
    }
    const raw = engine.getFrame(1).levelRaw;
    const before = engine.getAudioState();
    expect(before.autoGain).toBe(1);
    engine.agc = true;
    vi.advanceTimersByTime(10);
    const level = engine.getFrame(1).level;
    expect(level).toBeGreaterThan(raw);
    vi.advanceTimersByTime(10);
    const f = engine.getFrame(2);
    expect(f.levelRaw).toBeCloseTo(raw);
    expect(f.peak).toBeCloseTo(0.02);
    expect(f.level).toBeCloseTo(2 * level);
    expect(engine.getAudioState().room).toEqual(before.room);
    engine.stop();
  });
});
