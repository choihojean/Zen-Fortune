import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { drawCredits, normalizeTiers, parseRoster, type CreditWinner } from '@/lib/auroradio/roster';
import { pullState, pushState, type RemoteFailure } from '@/lib/auroradio/remote';
import type { SavedResult, StateField, StatePatch } from '@/lib/auroradio/state';
import type { PrizeTier } from '@/lib/chuseok/draw';

/**
 * 오로라디오 럭키드로우 무대 — 영화관 컨셉.
 * 페이지를 열면 바로 무대(대기 화면)다. 명단·인원·멘트는 운영자 패널(S 키 또는 ⚙)에서 따로 연다.
 * 흐름: 대기(거리 영상 반복 + 로비 음악) → Space → 본편 영상 + 본편 음악
 *       → 엔딩 크레딧(금빛 영상 반복 위로 축하 멘트와 당첨자 이름이 올라와 가운데에서 멈춤) → R 대기 화면으로
 * 추첨은 브라우저 안에서 한다. 명단·당첨 인원·멘트·마지막 결과는 서버(Supabase)에 저장되어
 * 어느 기기에서 로그인해도 같은 내용이 보인다. localStorage 는 사본이다: 서버가 안 될 때도 무대는 돌아가고,
 * 올리지 못한 변경은 표시해 두었다가 다음에 다시 올린다.
 */

interface Props {
  title: string;
  /** 대기 화면에서 반복되는 영상. 없으면 타이틀 카드만. */
  idleVideo?: string;
  /** 대기 화면에서 반복되는 음악. */
  idleAudio?: string;
  /** Space 를 누르면 한 번 재생되는 본편 영상. 없거나 로드에 실패하면 필름 카운트다운으로 대체. */
  drawVideo?: string;
  /** 본편 시작과 함께 한 번 재생되는 음악 (크레딧까지 이어진다). */
  drawAudio?: string;
  /** 크레딧 배경으로 반복되는 영상. 없으면 본편 마지막 프레임을 그대로 둔다. */
  creditsVideo?: string;
  /** creditsVideo 를 불러오지 못했을 때 대신 쓸 영상 (외부 저장소 장애 대비). */
  creditsVideoFallback?: string;
  /** 크레딧 뒤 배경을 얼마나 어둡게 덮을지 (0~1). */
  creditsDim?: number;
  /** 축하 멘트 기본값. 설정 화면에서 바꿀 수 있다. */
  defaultMessage?: string;
  defaultTiers: PrizeTier[];
  /** 무대 상태를 읽고 쓰는 API 주소. */
  stateEndpoint?: string;
}

type Phase = 'idle' | 'playing' | 'credits' | 'settled';

/** 서버 저장 상태. loading: 처음 불러오는 중 · synced: 서버와 같음 · saving: 올리는 중 · 나머지는 실패 사유 */
type Sync = 'loading' | 'synced' | 'saving' | RemoteFailure;
type LocalState = Required<StatePatch>;

const SYNC_TEXT: Record<Sync, string> = {
  loading: '서버에서 명단을 불러오는 중…',
  saving: '서버에 저장하는 중…',
  synced: '서버에 저장됨 · 다른 기기에서 로그인해도 같은 명단과 결과가 보입니다',
  error: '서버에 연결하지 못했습니다 · 지금 내용은 이 브라우저에만 있습니다',
  auth: '로그인이 만료되었습니다 · 다시 로그인하면 서버에 저장됩니다',
  not_ready: '서버 저장소가 아직 없습니다 · 지금은 이 브라우저에만 저장됩니다',
};
const STATE_FIELDS: StateField[] = ['rosterText', 'tiers', 'message', 'lastResult'];

const ROSTER_KEY = 'jb-auroradio-roster';
const TIERS_KEY = 'jb-auroradio-tiers';
const RESULT_KEY = 'jb-auroradio-last-result';
const MESSAGE_KEY = 'jb-auroradio-message';
/** 서버로 아직 올리지 못한 항목 이름들. 다음에 열었을 때 이 항목은 서버 값 대신 이 브라우저 값을 올린다. */
const UNSYNCED_KEY = 'jb-auroradio-unsynced';
const SAVE_DEBOUNCE_MS = 700;
const RETRY_MIN_MS = 3000;
const RETRY_MAX_MS = 30000;
const FALLBACK_PLAY_MS = 4200;
/** 저장된 결과가 있을 때 Space 를 한 번 더 눌러야 새로 추첨한다. 이 시간이 지나면 확인이 풀린다. */
const REDRAW_ARM_MS = 8000;
/** 본편이 시작되면 로비 음악을 이 시간에 걸쳐 줄인다 (초). */
const IDLE_AUDIO_FADE_SEC = 1.7;
/** 크레딧이 올라오는 속도: 1초에 화면 높이의 몇 % */
const ROLL_VH_PER_SEC = 17;

function load<T>(key: string): T | null {
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}
function save(key: string, value: unknown) {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* 저장 실패해도 무대는 계속 동작 */
  }
}
function drop(key: string) {
  try {
    window.localStorage.removeItem(key);
  } catch {
    /* noop */
  }
}

function fmtTime(iso: string): string {
  return new Intl.DateTimeFormat('ko-KR', { month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date(iso));
}

export default function CreditsStage({
  title,
  idleVideo,
  idleAudio,
  drawVideo,
  drawAudio,
  creditsVideo: creditsVideoProp,
  creditsVideoFallback,
  creditsDim = 0,
  defaultMessage = '당첨을 축하합니다',
  defaultTiers,
  stateEndpoint = '/api/admin/auroradio/state',
}: Props) {
  const [panelOpen, setPanelOpen] = useState(false);
  const [rosterText, setRosterText] = useState('');
  const [tiers, setTiers] = useState<PrizeTier[]>(defaultTiers);
  const [message, setMessage] = useState(defaultMessage);
  const [lastResult, setLastResult] = useState<SavedResult | null>(null);
  const [hydrated, setHydrated] = useState(false);
  const [sync, setSync] = useState<Sync>('loading');

  const [rehearsal, setRehearsal] = useState(false);
  const [phase, setPhase] = useState<Phase>('idle');
  const [winners, setWinners] = useState<CreditWinner[]>([]);
  const [stageTiers, setStageTiers] = useState<PrizeTier[]>(defaultTiers);
  const [videoOk, setVideoOk] = useState<boolean>(!!drawVideo);
  const [showStarted, setShowStarted] = useState(false);
  const [creditsVideo, setCreditsVideo] = useState(creditsVideoProp);
  const [muted, setMuted] = useState(false);
  /** 브라우저가 자동재생을 막아 대기 음악이 아직 시작되지 못한 상태 */
  const [audioLocked, setAudioLocked] = useState(false);
  /** 저장된 결과를 덮어쓰기 전, Space 두 번째 입력을 기다리는 상태 */
  const [armed, setArmed] = useState(false);
  const [rollSec, setRollSec] = useState(6);

  const videoRef = useRef<HTMLVideoElement>(null);
  const idleVideoRef = useRef<HTMLVideoElement>(null);
  const creditsVideoRef = useRef<HTMLVideoElement>(null);
  const idleAudioRef = useRef<HTMLAudioElement>(null);
  const drawAudioRef = useRef<HTMLAudioElement>(null);
  const rollRef = useRef<HTMLDivElement>(null);
  const timersRef = useRef<number[]>([]);
  /** 서버로 올릴 차례를 기다리는 변경 */
  const pendingRef = useRef<StatePatch | null>(null);
  const flushingRef = useRef(false);
  const pulledRef = useRef(false);
  const saveTimerRef = useRef(0);
  const retryMsRef = useRef(RETRY_MIN_MS);
  const pullRef = useRef<() => void>(() => {});
  const latestRef = useRef<LocalState>({ rosterText: '', tiers: defaultTiers, message: defaultMessage, lastResult: null });
  latestRef.current = { rosterText, tiers, message, lastResult };

  const roster = useMemo(() => parseRoster(rosterText), [rosterText]);
  const cleanTiers = useMemo(() => normalizeTiers(tiers), [tiers]);
  const totalRequested = cleanTiers.reduce((s, t) => s + t.count, 0);

  // ── 서버 저장 ─────────────────────────────
  /** 기다리는 변경을 서버로 올린다. 실패하면 되돌려 놓고, 연결 문제면 간격을 늘려 가며 다시 시도한다. */
  const flush = useCallback(async () => {
    window.clearTimeout(saveTimerRef.current);
    if (flushingRef.current || !pendingRef.current) return;
    flushingRef.current = true;
    try {
      while (pendingRef.current) {
        const patch: StatePatch = pendingRef.current;
        pendingRef.current = null;
        setSync('saving');
        const res = await pushState(stateEndpoint, patch);
        if (res === 'ok') {
          retryMsRef.current = RETRY_MIN_MS;
          continue;
        }
        // 올리는 사이에 들어온 더 새 변경이 이기도록 되돌려 놓는다
        pendingRef.current = { ...patch, ...(pendingRef.current ?? {}) };
        setSync(res);
        if (res === 'error') {
          saveTimerRef.current = window.setTimeout(() => void flush(), retryMsRef.current);
          retryMsRef.current = Math.min(RETRY_MAX_MS, retryMsRef.current * 2);
        }
        return;
      }
      drop(UNSYNCED_KEY);
      setSync('synced');
      // 처음에 서버 상태를 받지 못한 채 올리기만 했다면, 연결이 된 지금 나머지 항목을 받아 온다
      if (!pulledRef.current) pullRef.current();
    } finally {
      flushingRef.current = false;
    }
  }, [stateEndpoint]);

  /** 변경을 서버 저장 대기열에 넣는다. delay 0 이면 바로 올린다 (추첨 결과처럼 잃으면 안 되는 것). */
  const queue = useCallback(
    (patch: StatePatch, delay = SAVE_DEBOUNCE_MS) => {
      pendingRef.current = { ...(pendingRef.current ?? {}), ...patch };
      save(UNSYNCED_KEY, Object.keys(pendingRef.current));
      window.clearTimeout(saveTimerRef.current);
      if (delay <= 0) void flush();
      else saveTimerRef.current = window.setTimeout(() => void flush(), delay);
    },
    [flush],
  );

  /** 서버 상태를 받아 화면에 반영한다. 이 브라우저에서 아직 올리지 못한 항목은 덮어쓰지 않고 올린다. */
  const pull = useCallback(async () => {
    const res = await pullState(stateEndpoint);
    if (res.kind !== 'ok') {
      // 올릴 변경이 남아 있으면 그쪽 재시도가 상태를 관리한다
      if (!pendingRef.current) setSync(res.kind);
      return;
    }
    pulledRef.current = true;
    const local = latestRef.current;
    const stale = (load<string[]>(UNSYNCED_KEY) ?? []).filter((k): k is StateField => (STATE_FIELDS as string[]).includes(k));
    const mine = new Set<StateField>([...stale, ...(Object.keys(pendingRef.current ?? {}) as StateField[])]);
    const up: StatePatch = {};
    const keep = <K extends StateField>(k: K) => {
      up[k] = local[k];
    };
    for (const k of stale) keep(k);

    const remote = res.state;
    if (!remote) {
      // 서버에 아직 아무것도 없다 → 이 브라우저에 있던 명단·결과를 그대로 올린다
      if (local.rosterText.trim() || local.lastResult) for (const k of STATE_FIELDS) keep(k);
    } else {
      if (!mine.has('rosterText')) {
        // 서버 명단이 비어 있는데 여기에만 명단이 있으면 지우지 않고 올린다
        if (remote.rosterText.trim() || !local.rosterText.trim()) setRosterText(remote.rosterText);
        else keep('rosterText');
      }
      if (!mine.has('tiers') && remote.tiers.length > 0) setTiers(remote.tiers);
      if (!mine.has('message') && remote.message.trim()) setMessage(remote.message);
      if (!mine.has('lastResult')) setLastResult(remote.lastResult);
    }

    if (Object.keys(up).length > 0) queue({ ...up, ...(pendingRef.current ?? {}) }, 0);
    else setSync(pendingRef.current ? 'saving' : 'synced');
  }, [stateEndpoint, queue]);
  pullRef.current = () => void pull();

  // 이 브라우저의 사본을 먼저 보여 주고, 곧바로 서버 상태를 받아 온다
  useEffect(() => {
    const r = load<string>(ROSTER_KEY);
    const t = load<PrizeTier[]>(TIERS_KEY);
    const m = load<string>(MESSAGE_KEY);
    const local: LocalState = {
      rosterText: typeof r === 'string' ? r : '',
      tiers: Array.isArray(t) && t.length > 0 ? t : defaultTiers,
      message: typeof m === 'string' && m.trim() ? m : defaultMessage,
      lastResult: load<SavedResult>(RESULT_KEY),
    };
    setRosterText(local.rosterText);
    setTiers(local.tiers);
    setMessage(local.message);
    setLastResult(local.lastResult);
    latestRef.current = local;
    setHydrated(true);
    void pull();
    return () => window.clearTimeout(saveTimerRef.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    if (hydrated) save(ROSTER_KEY, rosterText);
  }, [rosterText, hydrated]);
  useEffect(() => {
    if (hydrated) save(TIERS_KEY, tiers);
  }, [tiers, hydrated]);
  useEffect(() => {
    if (hydrated) save(MESSAGE_KEY, message);
  }, [message, hydrated]);
  useEffect(() => {
    if (!hydrated) return;
    if (lastResult) save(RESULT_KEY, lastResult);
    else drop(RESULT_KEY);
  }, [lastResult, hydrated]);

  // 패널을 닫으면 기다리지 않고 바로 올린다
  useEffect(() => {
    if (!panelOpen && pendingRef.current) void flush();
  }, [panelOpen, flush]);

  // 창을 닫거나 떠나는 순간 남은 변경을 마지막으로 한 번 더 보낸다 (실패해도 표시가 남아 다음에 다시 올린다)
  useEffect(() => {
    const onHide = () => {
      if (pendingRef.current) void pushState(stateEndpoint, pendingRef.current, { keepalive: true });
    };
    window.addEventListener('pagehide', onHide);
    return () => window.removeEventListener('pagehide', onHide);
  }, [stateEndpoint]);

  // 다른 기기에서 바꾼 명단이 보이도록, 대기 화면으로 돌아올 때 서버 상태를 다시 받는다
  useEffect(() => {
    if (phase !== 'idle') return;
    const onVisible = () => {
      if (document.visibilityState === 'visible' && pulledRef.current && !pendingRef.current && !flushingRef.current) void pull();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [phase, pull]);

  const retrySync = () => {
    if (pendingRef.current) void flush();
    else {
      setSync('loading');
      void pull();
    }
  };

  const clearTimers = useCallback(() => {
    for (const t of timersRef.current) {
      window.clearTimeout(t);
      window.clearInterval(t);
    }
    timersRef.current = [];
  }, []);
  useEffect(() => () => clearTimers(), [clearTimers]);

  // ── 운영자 패널 ─────────────────────────────
  const editRoster = (text: string) => {
    setRosterText(text);
    queue({ rosterText: text });
  };
  const editMessage = (text: string) => {
    setMessage(text);
    queue({ message: text });
  };
  const editTiers = (next: PrizeTier[]) => {
    setTiers(next);
    queue({ tiers: next });
  };
  const updateTier = (i: number, patch: Partial<PrizeTier>) => editTiers(tiers.map((t, idx) => (idx === i ? { ...t, ...patch } : t)));
  const addTier = () => editTiers([...tiers, { name: '', count: 1 }]);
  const removeTier = (i: number) => {
    if (tiers.length > 1) editTiers(tiers.filter((_, idx) => idx !== i));
  };

  const replayLast = () => {
    if (!lastResult) return;
    clearTimers();
    for (const m of [videoRef.current, drawAudioRef.current]) m?.pause();
    setRehearsal(false);
    setStageTiers(lastResult.tiers);
    setWinners(lastResult.winners);
    setPhase('settled');
    setPanelOpen(false);
  };

  const clearLast = () => {
    if (!lastResult) return;
    if (!window.confirm('저장된 지난 추첨 결과를 지울까요? 다른 기기에서도 지워집니다. 명단은 그대로 둡니다.')) return;
    drop(RESULT_KEY);
    setLastResult(null);
    queue({ lastResult: null }, 0);
  };

  /** 어느 단계에서든 대기 화면으로 되돌린다. 저장된 결과는 건드리지 않는다. */
  const resetStage = useCallback(() => {
    clearTimers();
    for (const m of [videoRef.current, creditsVideoRef.current, drawAudioRef.current]) m?.pause();
    setWinners([]);
    setArmed(false);
    setPhase('idle');
  }, [clearTimers]);

  /** 대기 음악 시작. 사용자 입력 전이라 브라우저가 막으면 잠금 상태로 두고 첫 입력 때 다시 시도한다. */
  const startLobby = useCallback(() => {
    const a = idleAudioRef.current;
    if (!a) return;
    a.volume = 1;
    a.play()
      .then(() => setAudioLocked(false))
      .catch((e: unknown) => {
        if ((e as { name?: string })?.name === 'NotAllowedError') setAudioLocked(true);
      });
  }, []);

  // 단계에 맞춰 대기 영상·로비 음악·크레딧 영상을 돌린다.
  useEffect(() => {
    const quiet = (p: Promise<void> | undefined) => p?.catch(() => {});
    if (phase === 'idle') {
      setShowStarted(false);
      const v = idleVideoRef.current;
      if (v) {
        v.currentTime = 0;
        quiet(v.play());
      }
      const a = idleAudioRef.current;
      if (a) {
        a.currentTime = 0;
        startLobby();
      }
      const d = drawAudioRef.current;
      if (d) {
        d.pause();
        d.currentTime = 0;
      }
    }
    if (phase === 'credits' || phase === 'settled') {
      idleAudioRef.current?.pause();
      idleVideoRef.current?.pause();
      const c = creditsVideoRef.current;
      if (c && c.paused) quiet(c.play());
    }
  }, [phase, startLobby]);

  // 자동재생이 막혔으면 화면 아무 곳이나 처음 누를 때 대기 음악을 켠다
  useEffect(() => {
    if (!audioLocked || phase !== 'idle') return;
    const onPointer = () => startLobby();
    window.addEventListener('pointerdown', onPointer);
    return () => window.removeEventListener('pointerdown', onPointer);
  }, [audioLocked, phase, startLobby]);

  // 덮어쓰기 확인은 잠깐만 유지한다
  useEffect(() => {
    if (!armed) return;
    const t = window.setTimeout(() => setArmed(false), REDRAW_ARM_MS);
    return () => window.clearTimeout(t);
  }, [armed]);

  // 크레딧 도중에 대체 영상으로 바뀌면 새 영상을 이어서 재생한다
  useEffect(() => {
    if (phase === 'credits' || phase === 'settled') creditsVideoRef.current?.play().catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [creditsVideo]);

  useEffect(() => {
    for (const a of [idleAudioRef.current, drawAudioRef.current]) if (a) a.muted = muted;
  }, [muted]);

  // ── 무대 ─────────────────────────────
  const startDraw = useCallback(() => {
    // 서버 명단을 받기 전에는 시작하지 않는다 (이 브라우저의 옛 명단으로 뽑는 일을 막는다)
    if (phase !== 'idle' || sync === 'loading') return;
    // 명단이나 인원이 비어 있으면 추첨 대신 운영자 패널을 연다
    if (roster.entries.length === 0 || cleanTiers.length === 0) {
      setPanelOpen(true);
      return;
    }
    // 저장된 실제 결과가 있으면 한 번 더 눌러야 덮어쓴다
    if (!rehearsal && lastResult && !armed) {
      setArmed(true);
      return;
    }
    setArmed(false);
    const picked = drawCredits(roster.entries, cleanTiers);
    if (picked.length === 0) return;
    setStageTiers(cleanTiers);
    setWinners(picked);
    if (!rehearsal) {
      const result: SavedResult = { at: new Date().toISOString(), tiers: cleanTiers, winners: picked, poolSize: roster.entries.length };
      save(RESULT_KEY, result);
      setLastResult(result);
      queue({ lastResult: result }, 0);
    }
    setPhase('playing');

    const v = videoRef.current;
    if (videoOk && v) {
      v.currentTime = 0;
      v.play().catch(() => setVideoOk(false));
    }
    const music = drawAudioRef.current;
    if (music) {
      music.currentTime = 0;
      music.play().catch(() => {});
    }
    const c = creditsVideoRef.current;
    if (c) c.currentTime = 0;
  }, [phase, sync, roster.entries, cleanTiers, rehearsal, lastResult, armed, videoOk, queue]);

  // 본편이 끝나면 크레딧으로
  useEffect(() => {
    if (phase !== 'playing') return;
    if (!videoOk) {
      const t = window.setTimeout(() => setPhase('credits'), FALLBACK_PLAY_MS);
      timersRef.current.push(t);
      return () => window.clearTimeout(t);
    }
    const id = window.setInterval(() => {
      const v = videoRef.current;
      if (!v) return;
      // 로비 음악은 본편 시작과 함께 서서히 줄인다
      const jazz = idleAudioRef.current;
      if (jazz && !jazz.paused) {
        jazz.volume = Math.max(0, 1 - v.currentTime / IDLE_AUDIO_FADE_SEC);
        if (v.currentTime > IDLE_AUDIO_FADE_SEC) jazz.pause();
      }
      if (v.ended) {
        window.clearInterval(id);
        setPhase('credits');
      }
    }, 50);
    timersRef.current.push(id);
    return () => window.clearInterval(id);
  }, [phase, videoOk]);

  // 크레딧 길이에 맞춰 올라오는 시간을 정하고, 다 올라오면 정착
  useLayoutEffect(() => {
    if (phase !== 'credits') return;
    const block = rollRef.current;
    const vh = window.innerHeight;
    // 크레딧 창 아래 끝에서 시작해 창 가운데에서 멈춘다
    const windowH = block?.parentElement?.offsetHeight ?? vh;
    const distance = windowH / 2 + (block?.offsetHeight ?? windowH / 2) / 2;
    const sec = Math.min(24, Math.max(3.5, distance / ((ROLL_VH_PER_SEC / 100) * vh)));
    setRollSec(sec);
    const t = window.setTimeout(() => setPhase('settled'), sec * 1000 + 300);
    timersRef.current.push(t);
    return () => window.clearTimeout(t);
  }, [phase]);

  const toggleFullscreen = () => {
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    else document.documentElement.requestFullscreen().catch(() => {});
  };

  const canOpenPanel = phase === 'idle' || phase === 'settled';

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const typing = !!target && ['INPUT', 'TEXTAREA'].includes(target.tagName);
      const isStart = e.code === 'Space' || e.code === 'Enter';
      const onStage = !panelOpen && !typing;

      // 첫 키 입력으로 대기 음악 잠금을 푼다 (상영을 시작하는 키는 제외)
      if (audioLocked && phase === 'idle' && !(isStart && onStage)) startLobby();

      // 밤하늘 추첨과 같은 패널 단축키
      if (e.code === 'KeyE' && e.shiftKey && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        if (panelOpen || canOpenPanel) setPanelOpen((o) => !o);
        return;
      }
      if (e.code === 'Escape') {
        if (panelOpen) setPanelOpen(false);
        setArmed(false);
        return;
      }
      if (!onStage || e.metaKey || e.ctrlKey || e.altKey) return;

      if (isStart) {
        e.preventDefault();
        if (phase === 'idle') startDraw();
      } else if (e.code === 'KeyS') {
        if (canOpenPanel) {
          setArmed(false);
          setPanelOpen(true);
        }
      } else if (e.code === 'KeyR') {
        resetStage();
      } else if (e.code === 'KeyF') {
        toggleFullscreen();
      } else if (e.code === 'KeyM') {
        // 음악이 아직 잠겨 있었다면 위에서 켰으므로 음소거로 뒤집지 않는다
        setMuted((m) => (audioLocked ? false : !m));
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [panelOpen, phase, audioLocked, canOpenPanel, startDraw, resetStage, startLobby]);

  // ── 렌더: 무대 ─────────────────────────────
  const showCredits = phase === 'credits' || phase === 'settled';
  const groups = stageTiers
    .map((tier, i) => ({ tier, list: winners.filter((w) => w.prize === `tier-${i}`) }))
    .filter((g) => g.list.length > 0);
  const roleCount = groups.filter((g) => g.tier.name).length;
  const twoCols = winners.length > 10;
  const lineCount = (twoCols ? Math.ceil(winners.length / 2) : winners.length) + roleCount * 1.1 + 2.2;
  // 본편이 실제로 그려지기 시작할 때까지는 대기 영상을 남겨 검은 화면이 끼지 않게 한다
  const showOnScreen = videoOk && (phase === 'playing' ? showStarted : showCredits && !creditsVideo);
  const idleOnScreen = phase === 'idle' || (phase === 'playing' && videoOk && !showStarted);
  const idleHint = armed
    ? '저장된 추첨 결과가 있습니다 · Space 를 한 번 더 누르면 새로 추첨합니다 · Esc 취소'
    : sync === 'loading'
      ? '저장된 명단을 불러오는 중…'
      : roster.entries.length === 0
        ? '명단이 비어 있습니다 · S 키로 운영자 패널을 열어 입력하세요'
        : `응모 ${roster.entries.length}명 · Space 키를 누르면 상영이 시작됩니다${audioLocked ? ' · M 대기 음악 켜기' : muted ? ' · 음소거' : ''}`;

  return (
    <div className={`ar-stage is-${phase} ${idleVideo ? 'has-idle-video' : ''}`} style={{ ['--ar-dim' as string]: creditsDim, ['--ar-lines' as string]: lineCount }}>
      {idleVideo && <video ref={idleVideoRef} className={`ar-video ${idleOnScreen ? 'is-visible' : ''}`} src={idleVideo} muted loop playsInline preload="auto" />}
      {drawVideo && (
        <video
          ref={videoRef}
          className={`ar-video ${showOnScreen ? 'is-visible' : ''}`}
          src={drawVideo}
          muted
          preload="auto"
          playsInline
          onError={() => setVideoOk(false)}
          onPlaying={() => setShowStarted(true)}
        />
      )}
      {creditsVideo && <video ref={creditsVideoRef} className={`ar-video ${showCredits ? 'is-visible' : ''}`} src={creditsVideo} muted loop playsInline preload="auto" onError={() => setCreditsVideo((cur) => (cur !== creditsVideoFallback ? creditsVideoFallback : cur))} />}
      {idleAudio && <audio ref={idleAudioRef} src={idleAudio} loop preload="auto" />}
      {drawAudio && <audio ref={drawAudioRef} src={drawAudio} preload="auto" />}
      <div className="ar-dim" aria-hidden="true" />
      {!idleVideo && <div className="ar-vignette" aria-hidden="true" />}

      {phase === 'idle' &&
        (idleVideo ? (
          <p className={`ar-hint ar-hint-bottom ar-hint-pill ${armed ? 'is-armed' : ''}`}>{idleHint}</p>
        ) : (
          <div className="ar-title-card">
            <p className="ar-eyebrow">Lucky Draw</p>
            <h1 className="ar-title">{title}</h1>
            <p className="ar-title-sub">
              응모 <b>{roster.entries.length}</b>명 · 당첨 {stageTiers.reduce((s, t) => s + t.count, 0)}명
            </p>
            <p className="ar-hint">{idleHint}</p>
          </div>
        ))}

      {phase === 'playing' && !videoOk && (
        <div className="ar-leader" aria-hidden="true">
          <div className="ar-leader-ring" />
          <span className="ar-leader-num n3">3</span>
          <span className="ar-leader-num n2">2</span>
          <span className="ar-leader-num n1">1</span>
        </div>
      )}

      {showCredits && (
        <div className="ar-roll-window">
        <div
          ref={rollRef}
          className={`ar-roll ${phase === 'settled' ? 'is-settled' : ''}`}
          style={{ ['--ar-roll-sec' as string]: `${rollSec}s` }}
        >
          <p className="ar-roll-eyebrow">Aurora Cinema · Lucky Draw</p>
          <h2 className="ar-roll-head">{message.trim() || defaultMessage}</h2>
          {groups.map((g, gi) => (
            <section className="ar-roll-group" key={gi} data-cols={twoCols ? 2 : 1}>
              {g.tier.name && <h3 className="ar-roll-role">{g.tier.name}</h3>}
              <ul className="ar-roll-names">
                {g.list.map((w) => (
                  <li key={w.id}>
                    <span className="ar-roll-name">{w.name}</span>
                    {w.note && <span className="ar-roll-note">{w.note}</span>}
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
        </div>
      )}

      {phase === 'settled' && <p className="ar-hint ar-hint-bottom">{rehearsal ? '리허설 종료 · 결과는 저장되지 않았습니다 · ' : ''}R 대기 화면으로</p>}
      {rehearsal && <div className="ar-badge">리허설 · 저장 안 됨</div>}

      <div className="ar-toolbar">
        <button type="button" onClick={toggleFullscreen} title="전체화면 (F)" aria-label="전체화면">⛶</button>
        <button type="button" onClick={() => setPanelOpen(true)} disabled={!canOpenPanel} title="운영자 패널 (S)" aria-label="운영자 패널 열기">⚙</button>
        <button type="button" onClick={resetStage} disabled={phase === 'idle'} title="대기 화면으로 (R)" aria-label="대기 화면으로">↺</button>
      </div>

      {panelOpen && <div className="ar-scrim" onClick={() => setPanelOpen(false)} aria-hidden="true" />}
      <aside className={`ar-panel ${panelOpen ? 'is-open' : ''}`} aria-hidden={!panelOpen} aria-label="운영자 패널">
        <header className="ar-panel-head">
          <div>
            <p className="ar-eyebrow">Operator Console</p>
            <h1 className="ar-panel-title">{title} 럭키드로우</h1>
          </div>
          <button type="button" className="ar-icon-btn" onClick={() => setPanelOpen(false)} aria-label="패널 닫기">
            ✕
          </button>
        </header>

        <p className={`ar-sync is-${sync}`} role="status">
          <span className="ar-sync-dot" aria-hidden="true" />
          <span>{SYNC_TEXT[sync]}</span>
          {(sync === 'error' || sync === 'auth' || sync === 'not_ready') && (
            <button type="button" className="ar-link-btn" onClick={retrySync}>
              다시 시도
            </button>
          )}
        </p>

        <section className="ar-block">
          <h2>응모자 명단</h2>
          <textarea
            className="ar-textarea"
            value={rosterText}
            onChange={(e) => editRoster(e.target.value)}
            placeholder={'한 줄에 한 명씩 붙여 넣으세요.\n이름 뒤에 쉼표로 부서를 적으면 이름 옆에 작게 표시됩니다.\n\n예)\n홍길동\n김철수, 디자인팀'}
            spellCheck={false}
            rows={9}
          />
          <p className="ar-meta">
            추첨 대상 <b>{roster.entries.length}</b>명
            {roster.duplicates > 0 && <> · 같은 줄 {roster.duplicates}건은 한 번만 반영</>}
          </p>
        </section>

        <section className="ar-block">
          <h2>당첨 인원</h2>
          <div className="ar-tiers">
            {tiers.map((t, i) => (
              <div className="ar-tier-row" key={i}>
                <input className="ar-input" value={t.name} placeholder="크레딧 소제목 (비워도 됨)" onChange={(e) => updateTier(i, { name: e.target.value })} />
                <input
                  className="ar-input ar-input-num"
                  type="number"
                  min={1}
                  max={200}
                  value={t.count}
                  onChange={(e) => updateTier(i, { count: Number(e.target.value) })}
                />
                <span className="ar-muted">명</span>
                <button type="button" className="ar-icon-btn" onClick={() => removeTier(i)} aria-label="삭제" disabled={tiers.length <= 1}>
                  ✕
                </button>
              </div>
            ))}
          </div>
          <div className="ar-actions">
            <button type="button" className="ar-btn ar-btn-ghost" onClick={addTier}>
              + 구분 추가
            </button>
            <span className="ar-muted">
              총 {totalRequested}명 추첨
              {totalRequested > roster.entries.length && roster.entries.length > 0 && ' · 명단보다 많아 명단 인원만큼만 뽑힙니다'}
            </span>
          </div>
        </section>

        <section className="ar-block">
          <h2>축하 멘트</h2>
          <input className="ar-input ar-input-wide" value={message} maxLength={40} placeholder={defaultMessage} onChange={(e) => editMessage(e.target.value)} />
          <p className="ar-meta ar-muted">엔딩 크레딧에서 당첨자 이름 위에 표시됩니다.</p>
        </section>

        <section className="ar-block">
          <h2>리허설</h2>
          <label className="ar-check">
            <input
              type="checkbox"
              checked={rehearsal}
              onChange={(e) => {
                setRehearsal(e.target.checked);
                setArmed(false);
              }}
            />
            <span>리허설 모드 — 추첨 결과를 저장하지 않습니다</span>
          </label>
          <p className="ar-meta ar-muted">켜져 있는 동안 무대 오른쪽 위에 빨간 표시가 뜹니다. 실제 추첨 전에 꼭 끄세요.</p>
        </section>

        {lastResult && (
          <section className="ar-block">
            <h2>지난 추첨 결과</h2>
            <p className="ar-meta">
              {fmtTime(lastResult.at)} · {lastResult.poolSize}명 중 {lastResult.winners.length}명 당첨
            </p>
            <div className="ar-actions">
              <button type="button" className="ar-btn ar-btn-ghost" onClick={replayLast}>
                결과 다시 보기
              </button>
              <button type="button" className="ar-btn ar-btn-ghost ar-danger" onClick={clearLast}>
                결과 지우기
              </button>
            </div>
          </section>
        )}

        <section className="ar-block">
          <h2>단축키</h2>
          <p className="ar-note">
            <kbd>Space</kbd> 상영 시작 · <kbd>R</kbd> 대기 화면으로 · <kbd>S</kbd> 이 패널 · <kbd>M</kbd> 음악 켜기/음소거 · <kbd>F</kbd> 전체화면 · <kbd>Esc</kbd> 패널 닫기
          </p>
          <p className="ar-note">패널을 열면 명단이 화면에 보입니다. 화면을 공유하기 전에 입력을 마쳐 주세요.</p>
        </section>
      </aside>
    </div>
  );
}
