import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { AudioEngine } from './audio/AudioEngine';
import { initDeckHost, type DeckHostHandlers } from './deck/host';
import { openSceneDeck } from './deck/openDeck';
import type { DeckAppState, DeckCommand } from './deck/protocol';
import { createDirectorRuntime } from './director/runtime';
import { Renderer } from './render/Renderer';
import { defaultScene } from './scenes';
import { initBridgeClient } from './synth/bridgeClient';
import {
  getSynthControl,
  registerAudioState,
  registerDirector,
  notifyManualLook,
} from './synth/control';
import { rerollPatch } from './synth/derive';
import { inlineCatalog } from './synth/generators';
import { getPinnedText, setPinnedText, subscribePinnedText } from './synth/pinnedText';
import { serializePatch } from './synth/schema';
import { AudioDebug, ControlPanel } from './ui/ControlPanel';
import { TimelinePanel } from './ui/TimelinePanel';
import { sanitizeSettings, useSettings, type Settings } from './ui/useSettings';
import { generateVariation, randomSeed } from './variation/generate';

/** Milliseconds of mouse inactivity before the panel + cursor fade out. */
const IDLE_TIMEOUT_MS = 3000;

function isEditableTarget(el: EventTarget | null): boolean {
  if (!(el instanceof HTMLElement)) return false;
  const tag = el.tagName;
  return tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA' || el.isContentEditable;
}

async function toggleFullscreen(): Promise<void> {
  try {
    if (document.fullscreenElement) {
      await document.exitFullscreen();
    } else {
      await document.documentElement.requestFullscreen();
    }
  } catch {
    // Fullscreen may be blocked; ignore.
  }
}

export function App(): React.ReactElement {
  const { settings, update, initialUiHidden } = useSettings();

  const variation = useMemo(() => generateVariation(settings.seed), [settings.seed]);

  const glCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const [engine] = useState(() => new AudioEngine());
  const [director] = useState(() => createDirectorRuntime(engine));
  const rendererRef = useRef<Renderer | null>(null);

  // Whether WebGL2 is usable. Seedshade requires it; false shows an explicit message.
  const [glAvailable, setGlAvailable] = useState(true);

  // Latest settings, readable from the rAF/engine callbacks without re-binding.
  const settingsRef = useRef<Settings>(settings);
  settingsRef.current = settings;

  // Host snapshots settingsRef on the same tick as runCommand. Write the ref
  // before React's setState so deck:state after a command is not stale.
  const applyUpdate = useCallback(
    (patch: Partial<Settings>) => {
      const next: Partial<Settings> = { ...patch };
      if (next.fixedHue !== undefined) {
        const hue = next.fixedHue;
        next.fixedHue = Number.isFinite(hue)
          ? Math.min(360, Math.max(0, hue))
          : settingsRef.current.fixedHue;
      }
      const current = settingsRef.current;
      settingsRef.current = sanitizeSettings({ ...current, ...next });
      if (settingsRef.current.seed !== current.seed) notifyManualLook('seed の変更');
      update(next);
    },
    [update],
  );

  // Latest variation, readable at Renderer-construction time.
  const variationRef = useRef(variation);
  variationRef.current = variation;

  const [audioDebug, setAudioDebug] = useState(false);
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);

  // Panel lock-hidden (H key / ui=hide) vs. transient idle fade.
  const [panelHidden, setPanelHidden] = useState(initialUiHidden);
  const [idle, setIdle] = useState(false);

  // ---- Pinned text nodes: Settings persists, synth/pinnedText owns the live copy ----
  // A layout effect so the store is seeded before the Renderer (a passive effect
  // below) derives its first patch. After that the store is the source of truth
  // (control.pinText / unpinText / text-follow write it) and Settings mirrors it.
  useLayoutEffect(() => {
    setPinnedText(settingsRef.current.pinnedText);
    return subscribePinnedText(() => applyUpdate({ pinnedText: getPinnedText() }));
  }, [applyUpdate]);

  const setTextLink = useCallback((textLink: boolean) => applyUpdate({ textLink }), [applyUpdate]);

  // ---- Engine + Renderer lifecycle (once) ----
  useEffect(() => {
    const glCanvas = glCanvasRef.current;
    if (!glCanvas) return;

    const unregister = registerAudioState(() => engine.getAudioState());
    const renderer = new Renderer({
      glCanvas,
      scene: defaultScene,
      engine,
      getGain: () => settingsRef.current.gain,
      getFixedHue: () =>
        settingsRef.current.hueMode === 'fixed' ? settingsRef.current.fixedHue : null,
      variation: variationRef.current,
      onAudioFrame: director.tick,
    });
    renderer.start();

    rendererRef.current = renderer;
    setGlAvailable(renderer.glAvailable);

    return () => {
      renderer.dispose();
      engine.stop();
      unregister();
      rendererRef.current = null;
    };
  }, [director, engine]);

  useEffect(() => registerDirector(director.status, director.manual), [director]);

  useEffect(() => {
    if (!settings.director) return;
    director.start(
      settingsRef.current.seed,
      new URLSearchParams(window.location.search).get('plan'),
    );
    return () => director.stop();
  }, [director, settings.director]);

  useEffect(() => {
    engine.agc = settings.agc;
  }, [engine, settings.agc]);

  const refreshDevices = useCallback(async () => {
    try {
      setDevices(await engine.listDevices());
    } catch {
      // 一覧を取得できない間も、すでに動いている入力は維持する。
    }
  }, [engine]);

  const startAudio = useCallback(
    async (deviceId = settingsRef.current.deviceId) => {
      if (await engine.start(deviceId)) await refreshDevices();
    },
    [engine, refreshDevices],
  );

  const selectDevice = useCallback(
    (deviceId: string) => {
      update({ deviceId });
      if (engine.requested) void startAudio(deviceId);
    },
    [engine, update, startAudio],
  );

  useEffect(() => {
    void refreshDevices();
    void startAudio();
    const md = navigator.mediaDevices;
    const onChange = (): void => void refreshDevices();
    md?.addEventListener?.('devicechange', onChange);
    return () => md?.removeEventListener?.('devicechange', onChange);
  }, [refreshDevices, startAudio]);

  // ---- Look gacha: reroll the seed ----
  const reroll = useCallback(() => {
    applyUpdate({ seed: randomSeed() });
  }, [applyUpdate]);

  // ---- Reroll details, same topology: keep the exact operators (id/generatorId/
  // generatorVersion/order) that Semantic Synth currently has — and with them the
  // audio-reactive glitch set gl/reactions.ts picked for that topology — but redraw
  // everything else (parameters/routes/palette/composition) from a fresh seed. This
  // is deliberately a separate action from `reroll` above (which swaps the whole
  // topology via the `seed` setting): `reroll` is the "new shape" gacha, this is the
  // "same shape, new details" one.
  const rerollDetails = useCallback((seed?: string) => {
    const control = getSynthControl();
    const current = control.getState().currentPatch;
    // The scene hasn't derived a patch yet (before the first frame) — nothing to reroll.
    if (!current) return;
    const next = rerollPatch(current, seed ?? randomSeed(), { catalog: inlineCatalog });
    control.proposePatch(JSON.parse(serializePatch(next)) as unknown);
  }, []);

  // ---- Tempo controls (delegate to the engine's TempoTracker) ----
  const onTap = useCallback(() => {
    engine.tapTempo();
  }, [engine]);
  const onTempoMultiply = useCallback(
    (f: 2 | 0.5) => {
      engine.tempoMultiply(f);
    },
    [engine],
  );
  const onTempoAuto = useCallback(() => {
    engine.tempoAuto();
  }, [engine]);

  const getAppState = useCallback((): DeckAppState => {
    const s = settingsRef.current;
    const tempo = engine.getTempoState();
    return {
      hueMode: s.hueMode,
      fixedHue: s.fixedHue,
      baseHue: rendererRef.current?.currentHue ?? s.fixedHue,
      background: s.background,
      seed: s.seed,
      bpm: tempo.bpm,
      tempoLocked: tempo.tempoLocked,
      audioRunning: engine.running,
      audioSilent: engine.silent,
      directorEnabled: s.director,
    };
  }, [engine]);

  const runCommand = useCallback(
    (command: DeckCommand): { ok: boolean; issues: string[] } => {
      switch (command.kind) {
        case 'seed:gacha':
          reroll();
          return { ok: true, issues: [] };
        case 'seed:set':
          applyUpdate({ seed: command.seed });
          return { ok: true, issues: [] };
        case 'patch:rerollDetails':
          rerollDetails(command.seed);
          return { ok: true, issues: [] };
        case 'hue:mode':
          applyUpdate({ hueMode: command.mode });
          return { ok: true, issues: [] };
        case 'hue:fixed':
          applyUpdate({ hueMode: 'fixed', fixedHue: command.hue });
          return { ok: true, issues: [] };
        case 'background:set':
          applyUpdate({ background: command.background });
          return { ok: true, issues: [] };
        case 'tempo:tap':
          onTap();
          return { ok: true, issues: [] };
        case 'tempo:multiply':
          onTempoMultiply(command.factor);
          return { ok: true, issues: [] };
        case 'tempo:auto':
          onTempoAuto();
          return { ok: true, issues: [] };
        case 'timeline:lock':
          return { ok: false, issues: ['timeline:lock is handled by host'] };
      }
    },
    [reroll, applyUpdate, rerollDetails, onTap, onTempoMultiply, onTempoAuto],
  );

  const getAppStateRef = useRef(getAppState);
  getAppStateRef.current = getAppState;
  const runCommandRef = useRef(runCommand);
  runCommandRef.current = runCommand;

  // Push variation changes (seed reroll / edit) to the renderer.
  useEffect(() => {
    rendererRef.current?.setVariation(variation);
  }, [variation]);

  // ---- Background class on <html> ----
  useEffect(() => {
    const root = document.documentElement;
    root.classList.toggle('bg-black', settings.background === 'black');
    root.classList.toggle('bg-transparent', settings.background === 'transparent');
  }, [settings.background]);

  // ---- Auto-gacha: reroll the look every N bars off the tempo grid ----
  useEffect(() => {
    if (!settings.autoGacha || settings.director) return;
    let lastGachaBar = engine.peekFrame().barCount;
    let paused = engine.silent;
    const id = window.setInterval(() => {
      if (settingsRef.current.director) return;
      const f = engine.peekFrame();
      if (engine.silent || paused || f.bpm <= 0) {
        // 自走した小節を復帰直後にまとめて数えない。
        lastGachaBar = f.barCount;
        paused = engine.silent;
        return;
      }
      if (f.barCount - lastGachaBar >= settings.gachaBars) {
        lastGachaBar = f.barCount;
        reroll();
      }
    }, 100);
    return () => window.clearInterval(id);
  }, [engine, settings.autoGacha, settings.director, settings.gachaBars, reroll]);

  // ---- Idle / cursor auto-hide ----
  useEffect(() => {
    let timer = 0;
    const wake = () => {
      setIdle(false);
      window.clearTimeout(timer);
      timer = window.setTimeout(() => setIdle(true), IDLE_TIMEOUT_MS);
    };
    wake();
    window.addEventListener('mousemove', wake);
    window.addEventListener('mousedown', wake);
    window.addEventListener('keydown', wake);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('mousemove', wake);
      window.removeEventListener('mousedown', wake);
      window.removeEventListener('keydown', wake);
    };
  }, []);

  useEffect(() => {
    document.documentElement.classList.toggle('cursor-hidden', idle);
  }, [idle]);

  // ---- Keyboard shortcuts ----
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (isEditableTarget(e.target) || e.metaKey || e.ctrlKey || e.altKey) return;
      const key = e.key;
      switch (key) {
        case 'a':
        case 'A':
          if (!e.repeat) applyUpdate({ director: !settingsRef.current.director });
          break;
        case 'i':
        case 'I':
          if (!e.repeat && !panelHidden) setAudioDebug((v) => !v);
          break;
        case 'h':
        case 'H':
          setAudioDebug(false);
          setPanelHidden((v) => !v);
          break;
        case 'f':
        case 'F':
          void toggleFullscreen();
          break;
        case 'b':
        case 'B':
          update({
            background: settingsRef.current.background === 'black' ? 'transparent' : 'black',
          });
          break;
        case 'r':
        case 'R':
          reroll();
          break;
        case 'd':
        case 'D':
          rerollDetails();
          break;
        case 's':
        case 'S':
          // D は rerollDetails（PR #49）が使っている。デッキ窓は S。
          if (!e.repeat) openSceneDeck();
          break;
        case 't':
        case 'T':
          onTap();
          break;
        default:
          break;
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [applyUpdate, update, reroll, rerollDetails, onTap, panelHidden]);

  // ---- 外部 CLI からの Bridge（?bridge=1 のときだけ有効） ----
  // デッキ host は BroadcastChannel のみなので常時起動する（ネットワーク副作用なし）。
  useEffect(() => {
    const handle = initBridgeClient();
    const handlers: DeckHostHandlers = {
      getAppState: () => getAppStateRef.current(),
      runCommand: (command) => runCommandRef.current(command),
    };
    const deck = initDeckHost(handlers);
    // StrictMode では effect が2回走るので、必ず畳んで多重接続を防ぐ。
    return () => {
      handle?.close();
      deck?.close();
    };
  }, []);

  return (
    <>
      <canvas id="vj-canvas-gl" ref={glCanvasRef} />
      {audioDebug && !panelHidden && <AudioDebug engine={engine} readDirector={director.status} />}
      <ControlPanel
        hidden={panelHidden}
        faded={idle && !panelHidden}
        settings={settings}
        update={applyUpdate}
        onDownloadDirectorLog={director.downloadLog}
        devices={devices}
        engine={engine}
        onStartAudio={() => void startAudio()}
        onRefreshDevices={() => void refreshDevices()}
        onSelectDevice={selectDevice}
        onToggleFullscreen={() => void toggleFullscreen()}
        onReroll={reroll}
        onRerollDetails={rerollDetails}
        onTap={onTap}
        onTempoMultiply={onTempoMultiply}
        onTempoAuto={onTempoAuto}
      />
      <TimelinePanel
        hidden={panelHidden}
        textLink={settings.textLink}
        onTextLinkChange={setTextLink}
      />
      {!glAvailable && (
        <div className="gl-required" role="alert">
          WebGL2 が必要です
        </div>
      )}
    </>
  );
}
