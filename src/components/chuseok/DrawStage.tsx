import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

/**
 * 타운홀 럭키드로우 무대.
 * 흐름: 설정 → 대기(idle) → 추첨 연출(gathering: 영상 또는 정지 이미지) → 등급별 공개(reveal) → 정착(settled)
 * 서버가 9명을 한 번에 뽑아 저장하고, 화면은 낮은 등급부터 순서대로 공개한다.
 * 리허설 모드는 서버를 호출하지 않고 화면만 흘려보낸다 (당첨 기록 없음).
 */

export interface StageCharacter {
  id: string;
  name: string;
  emoji: string;
  imageUrl: string | null;
}

export interface Tier {
  name: string;
  count: number;
}

interface Props {
  characters: StageCharacter[];
  defaultTiers: Tier[];
  /** 대기 화면 배경 (정지 이미지). */
  idleImage: string;
  /** 추첨 연출 영상. 없거나 로드에 실패하면 정지 이미지 + CSS 연출로 대체. */
  drawVideo?: string;
  /** 공개·정착 화면 배경. 없으면 영상 마지막 프레임(영상이 없으면 idleImage). */
  revealImage?: string;
}

type Entry = {
  id: number;
  employee_name: string;
  phone_display: string;
  character_id: string;
  is_winner: boolean;
  is_excluded: boolean;
  prize: string | null;
};

type Winner = {
  id: number;
  name: string;
  contact: string;
  characterId: string;
  prize: string;
};

type Phase = 'idle' | 'gathering' | 'reveal' | 'settled';
type Mode = 'setup' | 'stage';

const MEDALS = ['🥇', '🥈', '🥉', '🎁', '🎁', '🎁'];
/** 등급 순서 → 송편 색. 금 1 · 은 3 · 동 5 처럼 위에서 아래로. 4등급 이후는 동. */
const TONES = ['gold', 'silver', 'bronze'] as const;
type Tone = (typeof TONES)[number];
const toneOf = (tierIndex: number): Tone => TONES[Math.min(tierIndex, TONES.length - 1)];
const TONE_LABEL: Record<Tone, string> = { gold: '금 송편', silver: '은 송편', bronze: '동 송편' };
const TONE_COLORS: Record<Tone, { light: string; base: string; deep: string }> = {
  gold: { light: '#fff1b8', base: '#f4c86a', deep: '#c98f2a' },
  silver: { light: '#ffffff', base: '#d9dee8', deep: '#8d97a8' },
  bronze: { light: '#f5c9a4', base: '#d18a52', deep: '#8f5426' },
};

/**
 * 송편 그림. /chuseok/stage/songpyeon-<tone>.png 가 있으면 그 이미지를, 없으면 SVG 로 그린다.
 * 이미지는 투명 배경 PNG, 정면에서 본 반달 모양, 가로가 긴 비율(약 5:3) 을 권장.
 */
function SongpyeonArt({ tone }: { tone: Tone }) {
  const [imgOk, setImgOk] = useState(true);
  const c = TONE_COLORS[tone];
  if (imgOk) {
    return <img className="st-sp-img" src={`/chuseok/stage/songpyeon-${tone}.png`} alt="" onError={() => setImgOk(false)} />;
  }
  const id = `sp-${tone}`;
  return (
    <svg className="st-sp-svg" viewBox="0 0 200 130" aria-hidden="true">
      <defs>
        <radialGradient id={`${id}-body`} cx="0.42" cy="0.3" r="0.8">
          <stop offset="0" stopColor={c.light} />
          <stop offset="0.55" stopColor={c.base} />
          <stop offset="1" stopColor={c.deep} />
        </radialGradient>
        <linearGradient id={`${id}-rim`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor={c.deep} stopOpacity="0" />
          <stop offset="1" stopColor={c.deep} stopOpacity="0.55" />
        </linearGradient>
      </defs>
      <ellipse cx="100" cy="118" rx="82" ry="9" fill="rgba(0,0,0,0.28)" />
      <path d="M14 112 C 30 30, 170 30, 186 112 Z" fill={`url(#${id}-body)`} />
      <path d="M14 112 C 30 30, 170 30, 186 112 Z" fill={`url(#${id}-rim)`} />
      <path d="M22 108 C 40 60, 90 44, 100 44" fill="none" stroke={c.deep} strokeOpacity="0.35" strokeWidth="3" strokeLinecap="round" />
      <path d="M100 44 C 110 44, 160 60, 178 108" fill="none" stroke={c.deep} strokeOpacity="0.35" strokeWidth="3" strokeLinecap="round" />
      <ellipse cx="72" cy="66" rx="18" ry="9" fill="#fff" fillOpacity="0.55" transform="rotate(-20 72 66)" />
      <circle cx="150" cy="58" r="4" fill="#fff" fillOpacity="0.8" />
    </svg>
  );
}
const FALLBACK_GATHER_MS = 4500;
const TIER_HOLD_MS = 6000;
const SETTLE_DELAY_MS = 1200;
/** 영상 재생 구간 중 이름 롤링을 보여줄 비율. 이후는 숨겨 클라이맥스를 가리지 않는다. */
const TICKER_HIDE_AT = 0.7;

function maskContact(contact: string): string {
  return contact.replace(/-(\d{3,4})-/, (_m, mid: string) => `-${'*'.repeat(mid.length)}-`);
}

function secureRandomInt(maxExclusive: number): number {
  if (maxExclusive <= 1) return 0;
  const buf = new Uint32Array(1);
  const limit = 0x100000000 - (0x100000000 % maxExclusive);
  for (;;) {
    crypto.getRandomValues(buf);
    if (buf[0] < limit) return buf[0] % maxExclusive;
  }
}

/** 리허설용 클라이언트 추첨. 서버와 같은 비복원 추출이지만 저장하지 않는다. */
function rehearsalDraw(pool: Entry[], tiers: Tier[]): Winner[] {
  const remaining = pool.slice();
  const out: Winner[] = [];
  for (const tier of tiers) {
    for (let i = 0; i < tier.count && remaining.length > 0; i++) {
      const idx = secureRandomInt(remaining.length);
      const [e] = remaining.splice(idx, 1);
      out.push({ id: e.id, name: e.employee_name, contact: e.phone_display, characterId: e.character_id, prize: tier.name });
    }
  }
  return out;
}

function groupByTier(winners: Winner[], tiers: Tier[]): { tier: Tier; winners: Winner[] }[] {
  const groups = tiers.map((tier) => ({ tier, winners: winners.filter((w) => w.prize === tier.name) }));
  const known = new Set(tiers.map((t) => t.name));
  for (const w of winners) {
    if (known.has(w.prize)) continue;
    known.add(w.prize);
    groups.push({ tier: { name: w.prize, count: 0 }, winners: winners.filter((x) => x.prize === w.prize) });
  }
  return groups.filter((g) => g.winners.length > 0 || g.tier.count > 0);
}

export default function DrawStage({ characters, defaultTiers, idleImage, drawVideo, revealImage }: Props) {
  const charMap = useMemo(() => new Map(characters.map((c) => [c.id, c])), [characters]);

  const [mode, setMode] = useState<Mode>('setup');
  const [tiers, setTiers] = useState<Tier[]>(defaultTiers);
  const [entries, setEntries] = useState<Entry[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [rehearsal, setRehearsal] = useState(false);
  const [phase, setPhase] = useState<Phase>('idle');
  const [winners, setWinners] = useState<Winner[]>([]);
  const [revealedTiers, setRevealedTiers] = useState(0); // 낮은 등급부터 몇 개 공개했는지
  const [stageError, setStageError] = useState<string | null>(null);
  const [tickerName, setTickerName] = useState('');
  const [videoOk, setVideoOk] = useState<boolean>(!!drawVideo);
  const [videoEnded, setVideoEnded] = useState(false);
  const [tickerVisible, setTickerVisible] = useState(true);

  const videoRef = useRef<HTMLVideoElement>(null);
  const timersRef = useRef<number[]>([]);
  const drawPromiseRef = useRef<Promise<Winner[]> | null>(null);

  const pool = useMemo(() => (entries ?? []).filter((e) => !e.is_excluded && !e.is_winner), [entries]);
  const existingWinners = useMemo(() => (entries ?? []).filter((e) => e.is_winner), [entries]);
  const totalRequested = tiers.reduce((s, t) => s + Math.max(0, t.count), 0);
  const groups = useMemo(() => groupByTier(winners, tiers), [winners, tiers]);
  const revealOrder = useMemo(() => groups.slice().reverse(), [groups]); // 낮은 등급 먼저

  const clearTimers = useCallback(() => {
    for (const t of timersRef.current) window.clearTimeout(t);
    timersRef.current = [];
  }, []);
  const later = useCallback((fn: () => void, ms: number) => {
    const t = window.setTimeout(fn, ms);
    timersRef.current.push(t);
  }, []);

  const loadEntries = useCallback(async () => {
    setLoadError(null);
    try {
      const res = await fetch('/api/admin/chuseok/entries', { cache: 'no-store' });
      if (!res.ok) throw new Error(`응모자 목록을 불러오지 못했어요 (${res.status})`);
      const data = (await res.json()) as { entries: Entry[] };
      setEntries(data.entries);
    } catch (err: any) {
      setLoadError(err?.message ?? '불러오기 실패');
    }
  }, []);

  useEffect(() => {
    loadEntries();
  }, [loadEntries]);

  useEffect(() => () => clearTimers(), [clearTimers]);

  // ── 설정 화면 동작 ─────────────────────────────
  const updateTier = (i: number, patch: Partial<Tier>) =>
    setTiers((prev) => prev.map((t, idx) => (idx === i ? { ...t, ...patch } : t)));
  const addTier = () => setTiers((prev) => [...prev, { name: '', count: 1 }]);
  const removeTier = (i: number) => setTiers((prev) => prev.filter((_, idx) => idx !== i));

  const resetWinnersOnly = async () => {
    const typed = window.prompt(
      `당첨 결과 ${existingWinners.length}건을 지웁니다. 응모자 목록은 그대로 남습니다.\n계속하려면 "초기화" 를 입력하세요.`
    );
    if (typed === null) return;
    if (typed.trim() !== '초기화') {
      window.alert('입력이 일치하지 않아 취소했어요.');
      return;
    }
    setBusy(true);
    try {
      const res = await fetch('/api/admin/chuseok/draw', { method: 'DELETE' });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) throw new Error(data.error || '초기화에 실패했어요.');
      await loadEntries();
      window.alert('당첨 결과를 지웠어요. 응모자는 그대로 추첨 대상입니다.');
    } catch (err: any) {
      window.alert(err?.message ?? '초기화에 실패했어요.');
    } finally {
      setBusy(false);
    }
  };

  const validTiers = () =>
    tiers
      .map((t) => ({ name: t.name.trim(), count: Math.floor(t.count) }))
      .filter((t) => t.name && t.count > 0);

  const enterStage = (asRehearsal: boolean) => {
    if (validTiers().length === 0) {
      window.alert('상품을 하나 이상 입력해 주세요.');
      return;
    }
    if (pool.length === 0) {
      window.alert('추첨 가능한 응모자가 없어요.');
      return;
    }
    setTiers(validTiers());
    setRehearsal(asRehearsal);
    setWinners([]);
    setRevealedTiers(0);
    setStageError(null);
    setVideoEnded(false);
    setPhase('idle');
    setMode('stage');
  };

  const replayExisting = () => {
    const ws: Winner[] = existingWinners.map((e) => ({
      id: e.id,
      name: e.employee_name,
      contact: e.phone_display,
      characterId: e.character_id,
      prize: e.prize ?? '당첨',
    }));
    setRehearsal(false);
    setWinners(ws);
    setStageError(null);
    setMode('stage');
    setPhase('settled');
    setRevealedTiers(99);
  };

  const backToSetup = () => {
    clearTimers();
    videoRef.current?.pause();
    setMode('setup');
    setPhase('idle');
    loadEntries();
  };

  // ── 무대 동작 ─────────────────────────────
  const requestDraw = useCallback(async (): Promise<Winner[]> => {
    if (rehearsal) {
      await new Promise((r) => setTimeout(r, 300));
      return rehearsalDraw(pool, tiers);
    }
    const res = await fetch('/api/admin/chuseok/draw', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prizes: tiers }),
    });
    const data = (await res.json().catch(() => ({}))) as {
      error?: string;
      winners?: { id: number; employee_name: string; contact: string; character_id: string; prize: string }[];
    };
    if (!res.ok) throw new Error(data.error || `추첨 요청 실패 (${res.status})`);
    return (data.winners ?? []).map((w) => ({
      id: w.id,
      name: w.employee_name,
      contact: w.contact,
      characterId: w.character_id,
      prize: w.prize,
    }));
  }, [rehearsal, pool, tiers]);

  const beginReveal = useCallback(
    (ws: Winner[]) => {
      setWinners(ws);
      setPhase('reveal');
      setRevealedTiers(1);
    },
    []
  );

  const startDraw = useCallback(() => {
    if (phase !== 'idle') return;
    setStageError(null);
    setPhase('gathering');
    setVideoEnded(false);
    setTickerVisible(true);
    drawPromiseRef.current = requestDraw();
    drawPromiseRef.current.catch(() => {});

    const v = videoRef.current;
    if (videoOk && v) {
      v.currentTime = 0;
      v.play().catch(() => {
        // 자동재생 차단 등 — 정지 이미지 연출로 대체
        setVideoOk(false);
      });
    }
  }, [phase, requestDraw, videoOk]);

  // 연출 종료 시점(영상 끝 또는 대체 타이머) 과 추첨 응답을 모두 기다린 뒤 공개
  useEffect(() => {
    if (phase !== 'gathering') return;
    let cancelled = false;
    const cueDone = videoOk
      ? new Promise<void>((resolve) => {
          if (videoEnded) resolve();
          else {
            const id = window.setInterval(() => {
              const v = videoRef.current;
              if (v && v.duration > 0) setTickerVisible(v.currentTime < v.duration * TICKER_HIDE_AT);
              if (v?.ended) {
                window.clearInterval(id);
                resolve();
              }
            }, 100);
            timersRef.current.push(id as unknown as number);
          }
        })
      : new Promise<void>((resolve) => later(resolve, FALLBACK_GATHER_MS));

    Promise.all([cueDone, drawPromiseRef.current ?? Promise.resolve([] as Winner[])])
      .then(([, ws]) => {
        if (cancelled) return;
        if (ws.length === 0) throw new Error('당첨자가 없습니다.');
        beginReveal(ws);
      })
      .catch((err: any) => {
        if (cancelled) return;
        setStageError(err?.message ?? '추첨에 실패했어요.');
        setPhase('idle');
      });
    return () => {
      cancelled = true;
    };
    // videoEnded 는 폴링으로도 잡으므로 의존성에 넣지 않는다
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, videoOk, beginReveal, later]);

  // 등급 자동 진행
  useEffect(() => {
    if (phase !== 'reveal') return;
    if (revealedTiers >= revealOrder.length) {
      later(() => setPhase('settled'), SETTLE_DELAY_MS);
      return;
    }
    later(() => setRevealedTiers((n) => n + 1), TIER_HOLD_MS);
  }, [phase, revealedTiers, revealOrder.length, later]);

  const advance = useCallback(() => {
    if (phase !== 'reveal') return;
    clearTimers();
    setRevealedTiers((n) => n + 1);
  }, [phase, clearTimers]);

  // 이름 섞기 (연출 중)
  useEffect(() => {
    if (phase !== 'gathering' || pool.length === 0) return;
    const id = window.setInterval(() => {
      setTickerName(pool[secureRandomInt(pool.length)].employee_name);
    }, 70);
    return () => window.clearInterval(id);
  }, [phase, pool]);

  // 키보드
  useEffect(() => {
    if (mode !== 'stage') return;
    const onKey = (e: KeyboardEvent) => {
      if (e.code === 'Space' || e.code === 'Enter') {
        e.preventDefault();
        if (phase === 'idle') startDraw();
        else if (phase === 'reveal') advance();
      } else if (e.code === 'Escape') {
        if (phase === 'idle' || phase === 'settled') backToSetup();
      } else if (e.key === 'f' || e.key === 'F') {
        toggleFullscreen();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, phase, startDraw, advance]);

  const toggleFullscreen = () => {
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    else document.documentElement.requestFullscreen().catch(() => {});
  };

  // ── 렌더 ─────────────────────────────
  if (mode === 'setup') {
    return (
      <div className="st-setup">
        <div className="st-setup-card">
          <p className="ch-eyebrow">Lucky Draw · Town Hall</p>
          <h1 className="st-setup-title">한가위 럭키드로우 무대</h1>

          <section className="st-setup-block">
            <h2>추첨 대상</h2>
            {loadError ? (
              <p className="st-error">{loadError}</p>
            ) : entries === null ? (
              <p className="st-muted">불러오는 중…</p>
            ) : (
              <p>
                응모 <b>{entries.length}</b>명 중 추첨 가능 <b>{pool.length}</b>명
                {existingWinners.length > 0 && (
                  <>
                    {' '}
                    · 이미 당첨 <b className="st-warn">{existingWinners.length}</b>명
                  </>
                )}
              </p>
            )}
            <div className="st-setup-actions">
              <button type="button" className="ch-btn ch-btn-ghost" onClick={loadEntries} disabled={busy}>
                응모자 새로고침
              </button>
              {existingWinners.length > 0 && (
                <>
                  <button type="button" className="ch-btn ch-btn-ghost" onClick={replayExisting} disabled={busy}>
                    당첨 결과 다시 보기
                  </button>
                  <button type="button" className="ch-btn ch-btn-ghost st-danger" onClick={resetWinnersOnly} disabled={busy}>
                    당첨 결과만 초기화 (응모자 유지)
                  </button>
                </>
              )}
            </div>
            {existingWinners.length > 0 && (
              <p className="st-note">
                이미 당첨된 사람은 추첨 대상에서 빠집니다. 테스트 후 실제 추첨 전에는 "당첨 결과만 초기화"로 되돌리세요.
              </p>
            )}
          </section>

          <section className="st-setup-block">
            <h2>상품</h2>
            <div className="st-tiers">
              {tiers.map((t, i) => (
                <div className="st-tier-row" key={i}>
                  <span className="st-medal">{MEDALS[i] ?? '🎁'}</span>
                  <input
                    className="st-input"
                    value={t.name}
                    placeholder="상품 이름 (예: 카페 포인트 5만원)"
                    onChange={(e) => updateTier(i, { name: e.target.value })}
                  />
                  <input
                    className="st-input st-input-num"
                    type="number"
                    min={1}
                    max={200}
                    value={t.count}
                    onChange={(e) => updateTier(i, { count: Number(e.target.value) })}
                  />
                  <span className="st-muted">명</span>
                  <button type="button" className="st-icon-btn" onClick={() => removeTier(i)} aria-label="삭제">
                    ✕
                  </button>
                </div>
              ))}
            </div>
            <div className="st-setup-actions">
              <button type="button" className="ch-btn ch-btn-ghost" onClick={addTier}>
                + 상품 추가
              </button>
              <span className="st-muted">
                총 {totalRequested}명 추첨 · 위에서 아래로 높은 등급, 화면은 낮은 등급부터 공개
              </span>
            </div>
          </section>

          <section className="st-setup-block st-setup-go">
            <button type="button" className="ch-btn ch-btn-ghost" onClick={() => enterStage(true)} disabled={busy || pool.length === 0}>
              리허설 (저장 안 함)
            </button>
            <button type="button" className="ch-btn ch-btn-primary st-go" onClick={() => enterStage(false)} disabled={busy || pool.length === 0}>
              실제 추첨 무대 열기
            </button>
            <p className="st-note">
              무대에서 <kbd>Space</kbd> 추첨 시작 · <kbd>Space</kbd> 다음 등급 바로 공개 · <kbd>F</kbd> 전체화면 · <kbd>Esc</kbd> 설정으로
            </p>
          </section>
        </div>
      </div>
    );
  }

  const showCards = phase === 'reveal' || phase === 'settled';
  const bgImage = showCards && revealImage ? revealImage : idleImage;
  const showVideoFrame = videoOk && (phase === 'gathering' || (showCards && !revealImage));

  return (
    <div className={`st-stage is-${phase} ${rehearsal ? 'is-rehearsal' : ''}`}>
      <img className="st-bg" src={bgImage} alt="" aria-hidden="true" />
      {drawVideo && (
        <video
          ref={videoRef}
          className={`st-video ${showVideoFrame ? 'is-visible' : ''}`}
          src={drawVideo}
          preload="auto"
          playsInline
          onError={() => setVideoOk(false)}
          onEnded={() => setVideoEnded(true)}
        />
      )}
      <div className="st-dim" aria-hidden="true" />

      {phase === 'gathering' && !videoOk && (
        <div className="st-fallback-fx" aria-hidden="true">
          {Array.from({ length: 18 }).map((_, i) => (
            <svg key={i} className="st-songpyeon" style={{ ['--i' as string]: i }} viewBox="0 0 32 18">
              <path d="M2 16 Q16 -8 30 16 Z" fill={['#f2f4e6', '#7ea77b', '#f7a99a'][i % 3]} />
            </svg>
          ))}
        </div>
      )}

      {phase === 'gathering' && tickerVisible && (
        <div className="st-ticker" aria-live="off">
          <span className="st-ticker-cap">누구일까요…</span>
          <span className="st-ticker-name">{tickerName || '…'}</span>
        </div>
      )}

      {phase === 'idle' && (
        <div className="st-idle">
          <p className="st-idle-eyebrow">주니어보드 · 한가위 이벤트</p>
          <h1 className="st-idle-title">한가위 럭키드로우</h1>
          <p className="st-idle-sub">
            응모 <b>{pool.length}</b>명 · 상품 {tiers.map((t) => `${t.name} ${t.count}명`).join(' · ')}
          </p>
          <p className="st-hint">Space 키를 누르면 추첨이 시작됩니다</p>
          {stageError && <p className="st-error st-error-stage">{stageError}</p>}
        </div>
      )}

      {showCards && (
        <div className="st-podium">
          {groups.map((g, gi) => {
            const orderIdx = revealOrder.findIndex((r) => r.tier.name === g.tier.name);
            const visible = orderIdx < revealedTiers;
            const isLatest = phase === 'reveal' && orderIdx === revealedTiers - 1;
            return (
              <section
                key={g.tier.name}
                className={`st-row st-row-${toneOf(gi)} ${visible ? 'is-visible' : ''} ${isLatest ? 'is-latest' : ''}`}
                data-size={g.winners.length}
              >
                <h2 className="st-row-title">
                  <span className="st-medal">{MEDALS[gi] ?? '🎁'}</span>
                  {g.tier.name} <small>· {TONE_LABEL[toneOf(gi)]} {g.winners.length}개</small>
                </h2>
                <div className="st-cards">
                  {g.winners.map((w, wi) => {
                    const c = charMap.get(w.characterId);
                    return (
                      <article key={w.id} className="st-sp" style={{ ['--i' as string]: wi }}>
                        <div className="st-sp-art">
                          <SongpyeonArt tone={toneOf(gi)} />
                          <div className="st-sp-name">{w.name}</div>
                        </div>
                        <div className="st-sp-meta">
                          {c?.imageUrl ? <img className="st-sp-avatar" src={c.imageUrl} alt="" /> : <span className="st-sp-avatar">{c?.emoji ?? '🌕'}</span>}
                          <span>{c?.name ?? w.characterId} · {maskContact(w.contact)}</span>
                        </div>
                      </article>
                    );
                  })}
                </div>
              </section>
            );
          })}
        </div>
      )}

      {phase === 'settled' && (
        <p className="st-hint st-hint-bottom">
          {rehearsal ? '리허설 종료 · 저장되지 않았습니다' : '당첨을 축하합니다 🎉'} · Esc 설정으로
        </p>
      )}
      {phase === 'reveal' && <p className="st-hint st-hint-bottom">Space 다음 등급</p>}

      {rehearsal && <div className="st-rehearsal-badge">리허설 · 저장 안 됨</div>}

      <div className="st-toolbar">
        <button type="button" onClick={toggleFullscreen} title="전체화면 (F)">⛶</button>
        <button type="button" onClick={backToSetup} disabled={phase === 'gathering' || phase === 'reveal'} title="설정으로 (Esc)">✕</button>
      </div>
    </div>
  );
}
