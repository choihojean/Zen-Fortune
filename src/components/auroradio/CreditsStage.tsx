import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { drawCredits, normalizeTiers, parseRoster, type CreditWinner } from '@/lib/auroradio/roster';
import type { PrizeTier } from '@/lib/chuseok/draw';

/**
 * 오로라디오 럭키드로우 무대 — 영화 컨셉.
 * 흐름: 설정(명단 입력) → 대기(타이틀 카드) → 영상 재생 → 엔딩 크레딧(당첨자 이름이 아래에서 올라와 멈춤)
 * 서버를 쓰지 않는다. 명단과 마지막 결과는 이 브라우저의 localStorage 에만 남는다.
 */

interface Props {
  title: string;
  /** 추첨 연출 영상. 없거나 로드에 실패하면 필름 카운트다운으로 대체. */
  drawVideo?: string;
  /** 대기 화면 배경 (보통 영상 첫 프레임). 없으면 타이틀 카드만. */
  idleImage?: string;
  /** 크레딧 배경. 없으면 영상 마지막 프레임을 그대로 둔다. */
  creditsImage?: string;
  /** 영상이 끝나기 몇 초 전부터 크레딧을 올릴지. 영상 자체에 엔딩 크레딧 장면이 있을 때 맞춘다. */
  creditsLeadSec?: number;
  /** 크레딧 뒤 배경을 얼마나 어둡게 덮을지 (0~1). */
  creditsDim?: number;
  defaultTiers: PrizeTier[];
}

type Phase = 'idle' | 'playing' | 'credits' | 'settled';
type Mode = 'setup' | 'stage';

type SavedResult = { at: string; tiers: PrizeTier[]; winners: CreditWinner[]; poolSize: number };

const ROSTER_KEY = 'jb-auroradio-roster';
const TIERS_KEY = 'jb-auroradio-tiers';
const RESULT_KEY = 'jb-auroradio-last-result';
const FALLBACK_PLAY_MS = 4200;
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
  drawVideo,
  idleImage,
  creditsImage,
  creditsLeadSec = 0,
  creditsDim = 0.72,
  defaultTiers,
}: Props) {
  const [mode, setMode] = useState<Mode>('setup');
  const [rosterText, setRosterText] = useState('');
  const [tiers, setTiers] = useState<PrizeTier[]>(defaultTiers);
  const [lastResult, setLastResult] = useState<SavedResult | null>(null);
  const [hydrated, setHydrated] = useState(false);

  const [rehearsal, setRehearsal] = useState(false);
  const [phase, setPhase] = useState<Phase>('idle');
  const [winners, setWinners] = useState<CreditWinner[]>([]);
  const [stageTiers, setStageTiers] = useState<PrizeTier[]>(defaultTiers);
  const [videoOk, setVideoOk] = useState<boolean>(!!drawVideo);
  const [rollSec, setRollSec] = useState(6);

  const videoRef = useRef<HTMLVideoElement>(null);
  const rollRef = useRef<HTMLDivElement>(null);
  const timersRef = useRef<number[]>([]);

  const roster = useMemo(() => parseRoster(rosterText), [rosterText]);
  const cleanTiers = useMemo(() => normalizeTiers(tiers), [tiers]);
  const totalRequested = cleanTiers.reduce((s, t) => s + t.count, 0);

  // 브라우저에 남겨 둔 명단·상품·지난 결과 불러오기
  useEffect(() => {
    setRosterText(load<string>(ROSTER_KEY) ?? '');
    const t = load<PrizeTier[]>(TIERS_KEY);
    if (Array.isArray(t) && t.length > 0) setTiers(t);
    setLastResult(load<SavedResult>(RESULT_KEY));
    setHydrated(true);
  }, []);
  useEffect(() => {
    if (hydrated) save(ROSTER_KEY, rosterText);
  }, [rosterText, hydrated]);
  useEffect(() => {
    if (hydrated) save(TIERS_KEY, tiers);
  }, [tiers, hydrated]);

  const clearTimers = useCallback(() => {
    for (const t of timersRef.current) {
      window.clearTimeout(t);
      window.clearInterval(t);
    }
    timersRef.current = [];
  }, []);
  useEffect(() => () => clearTimers(), [clearTimers]);

  // ── 설정 화면 ─────────────────────────────
  const updateTier = (i: number, patch: Partial<PrizeTier>) =>
    setTiers((prev) => prev.map((t, idx) => (idx === i ? { ...t, ...patch } : t)));
  const addTier = () => setTiers((prev) => [...prev, { name: '', count: 1 }]);
  const removeTier = (i: number) => setTiers((prev) => (prev.length > 1 ? prev.filter((_, idx) => idx !== i) : prev));

  const enterStage = (asRehearsal: boolean) => {
    if (roster.entries.length === 0) {
      window.alert('응모자 명단을 먼저 입력해 주세요.');
      return;
    }
    if (cleanTiers.length === 0) {
      window.alert('당첨 인원을 1명 이상 입력해 주세요.');
      return;
    }
    if (!asRehearsal && lastResult) {
      const ok = window.confirm(
        `${fmtTime(lastResult.at)} 추첨 결과(${lastResult.winners.length}명)가 이 브라우저에 남아 있습니다.\n새로 추첨하면 그 결과는 덮어씁니다. 계속할까요?`
      );
      if (!ok) return;
    }
    setRehearsal(asRehearsal);
    setStageTiers(cleanTiers);
    setWinners([]);
    setPhase('idle');
    setMode('stage');
  };

  const replayLast = () => {
    if (!lastResult) return;
    setRehearsal(false);
    setStageTiers(lastResult.tiers);
    setWinners(lastResult.winners);
    setPhase('settled');
    setMode('stage');
  };

  const clearLast = () => {
    if (!lastResult) return;
    if (!window.confirm('이 브라우저에 남은 지난 추첨 결과를 지울까요? 명단은 그대로 둡니다.')) return;
    drop(RESULT_KEY);
    setLastResult(null);
  };

  const backToSetup = useCallback(() => {
    clearTimers();
    videoRef.current?.pause();
    setMode('setup');
    setPhase('idle');
  }, [clearTimers]);

  // ── 무대 ─────────────────────────────
  const startDraw = useCallback(() => {
    if (phase !== 'idle') return;
    const picked = drawCredits(roster.entries, stageTiers);
    if (picked.length === 0) return;
    setWinners(picked);
    if (!rehearsal) {
      const result: SavedResult = { at: new Date().toISOString(), tiers: stageTiers, winners: picked, poolSize: roster.entries.length };
      save(RESULT_KEY, result);
      setLastResult(result);
    }
    setPhase('playing');

    const v = videoRef.current;
    if (videoOk && v) {
      v.currentTime = 0;
      v.play().catch(() => setVideoOk(false));
    }
  }, [phase, roster.entries, stageTiers, rehearsal, videoOk]);

  // 영상이 끝나면(또는 끝나기 creditsLeadSec 초 전) 크레딧으로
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
      const nearEnd = v.duration > 0 && v.currentTime >= v.duration - creditsLeadSec;
      if (v.ended || nearEnd) {
        window.clearInterval(id);
        setPhase('credits');
      }
    }, 100);
    timersRef.current.push(id);
    return () => window.clearInterval(id);
  }, [phase, videoOk, creditsLeadSec]);

  // 크레딧 길이에 맞춰 올라오는 시간을 정하고, 다 올라오면 정착
  useLayoutEffect(() => {
    if (phase !== 'credits') return;
    const block = rollRef.current;
    const vh = window.innerHeight;
    const distance = vh / 2 + (block?.offsetHeight ?? vh / 2) / 2;
    const sec = Math.min(24, Math.max(4, distance / ((ROLL_VH_PER_SEC / 100) * vh)));
    setRollSec(sec);
    const t = window.setTimeout(() => setPhase('settled'), sec * 1000 + 300);
    timersRef.current.push(t);
    return () => window.clearTimeout(t);
  }, [phase]);

  const toggleFullscreen = () => {
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    else document.documentElement.requestFullscreen().catch(() => {});
  };

  useEffect(() => {
    if (mode !== 'stage') return;
    const onKey = (e: KeyboardEvent) => {
      if (e.code === 'Space' || e.code === 'Enter') {
        e.preventDefault();
        if (phase === 'idle') startDraw();
      } else if (e.code === 'Escape') {
        if (phase === 'idle' || phase === 'settled') backToSetup();
      } else if (e.key === 'f' || e.key === 'F') {
        toggleFullscreen();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [mode, phase, startDraw, backToSetup]);

  // ── 렌더: 설정 ─────────────────────────────
  if (mode === 'setup') {
    return (
      <div className="ar-setup">
        <div className="ar-setup-card">
          <p className="ar-eyebrow">Lucky Draw · Console</p>
          <h1 className="ar-setup-title">{title} 럭키드로우</h1>

          <section className="ar-block">
            <h2>응모자 명단</h2>
            <textarea
              className="ar-textarea"
              value={rosterText}
              onChange={(e) => setRosterText(e.target.value)}
              placeholder={'한 줄에 한 명씩 붙여 넣으세요.\n이름 뒤에 쉼표로 부서를 적으면 이름 아래 작게 표시됩니다.\n\n예)\n홍길동\n김철수, 디자인팀'}
              spellCheck={false}
              rows={10}
            />
            <p className="ar-meta">
              추첨 대상 <b>{roster.entries.length}</b>명
              {roster.duplicates > 0 && <> · 같은 줄 {roster.duplicates}건은 한 번만 반영</>}
              <span className="ar-muted"> · 명단은 이 브라우저에만 저장됩니다</span>
            </p>
          </section>

          <section className="ar-block">
            <h2>당첨 인원</h2>
            <div className="ar-tiers">
              {tiers.map((t, i) => (
                <div className="ar-tier-row" key={i}>
                  <input
                    className="ar-input"
                    value={t.name}
                    placeholder="크레딧에 표시할 제목 (비워도 됨, 예: 주연상)"
                    onChange={(e) => updateTier(i, { name: e.target.value })}
                  />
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

          <section className="ar-block ar-go">
            <button type="button" className="ar-btn ar-btn-ghost" onClick={() => enterStage(true)}>
              리허설 (결과 저장 안 함)
            </button>
            <button type="button" className="ar-btn ar-btn-primary" onClick={() => enterStage(false)}>
              추첨 무대 열기
            </button>
            <p className="ar-note">
              무대에서 <kbd>Space</kbd> 추첨 시작 · 영상이 끝나면 엔딩 크레딧에 당첨자 이름이 올라옵니다 · <kbd>F</kbd> 전체화면 · <kbd>Esc</kbd> 설정으로
            </p>
          </section>
        </div>
      </div>
    );
  }

  // ── 렌더: 무대 ─────────────────────────────
  const showCredits = phase === 'credits' || phase === 'settled';
  const groups = stageTiers
    .map((tier, i) => ({ tier, list: winners.filter((w) => w.prize === `tier-${i}`) }))
    .filter((g) => g.list.length > 0);
  const lineCount = winners.length + groups.length * 1.8 + 3;
  const showVideo = videoOk && (phase === 'playing' || (showCredits && !creditsImage));

  return (
    <div className={`ar-stage is-${phase}`} style={{ ['--ar-dim' as string]: creditsDim, ['--ar-lines' as string]: lineCount }}>
      {idleImage && phase === 'idle' && <img className="ar-bg" src={idleImage} alt="" aria-hidden="true" />}
      {creditsImage && showCredits && <img className="ar-bg" src={creditsImage} alt="" aria-hidden="true" />}
      {drawVideo && (
        <video
          ref={videoRef}
          className={`ar-video ${showVideo ? 'is-visible' : ''}`}
          src={drawVideo}
          preload="auto"
          playsInline
          onError={() => setVideoOk(false)}
        />
      )}
      <div className="ar-dim" aria-hidden="true" />
      <div className="ar-vignette" aria-hidden="true" />

      {phase === 'idle' && (
        <div className="ar-title-card">
          <p className="ar-eyebrow">Lucky Draw</p>
          <h1 className="ar-title">{title}</h1>
          <p className="ar-title-sub">
            응모 <b>{roster.entries.length}</b>명 · 당첨 {stageTiers.reduce((s, t) => s + t.count, 0)}명
          </p>
          <p className="ar-hint">Space 키를 누르면 상영이 시작됩니다</p>
        </div>
      )}

      {phase === 'playing' && !videoOk && (
        <div className="ar-leader" aria-hidden="true">
          <div className="ar-leader-ring" />
          <span className="ar-leader-num n3">3</span>
          <span className="ar-leader-num n2">2</span>
          <span className="ar-leader-num n1">1</span>
        </div>
      )}

      {showCredits && (
        <div
          ref={rollRef}
          className={`ar-roll ${phase === 'settled' ? 'is-settled' : ''}`}
          style={{ ['--ar-roll-sec' as string]: `${rollSec}s` }}
        >
          <p className="ar-roll-eyebrow">{title} · Lucky Draw</p>
          <h2 className="ar-roll-head">당첨을 축하합니다</h2>
          {groups.map((g, gi) => (
            <section className="ar-roll-group" key={gi} data-cols={g.list.length > 10 ? 2 : 1}>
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
      )}

      {phase === 'settled' && <p className="ar-hint ar-hint-bottom">{rehearsal ? '리허설 종료 · 결과는 저장되지 않았습니다 · ' : ''}Esc 설정으로</p>}
      {rehearsal && <div className="ar-badge">리허설 · 저장 안 됨</div>}

      <div className="ar-toolbar">
        <button type="button" onClick={toggleFullscreen} title="전체화면 (F)">⛶</button>
        <button type="button" onClick={backToSetup} disabled={phase === 'playing' || phase === 'credits'} title="설정으로 (Esc)">✕</button>
      </div>
    </div>
  );
}
