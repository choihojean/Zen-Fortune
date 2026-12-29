/**
 * 오로라디오 럭키드로우 — 무대 상태(명단·당첨 인원·축하 멘트·마지막 추첨 결과)의 서버 저장.
 * 어느 기기에서 로그인해도 같은 명단과 결과가 보이도록 Supabase 의 auroradio_state 테이블 한 줄에 둔다.
 * 타입과 검증은 순수 함수이고, DB 함수는 SupabaseClient 를 인자로 받는다 (브라우저 번들에는 타입만 들어간다).
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import type { PrizeTier } from '@/lib/chuseok/draw';
import type { CreditWinner } from './roster';

export const STATE_TABLE = 'auroradio_state';
export const MAIN_STATE_ID = 'main';

export interface SavedResult {
  at: string;
  tiers: PrizeTier[];
  winners: CreditWinner[];
  poolSize: number;
}

export interface StageState {
  rosterText: string;
  tiers: PrizeTier[];
  message: string;
  lastResult: SavedResult | null;
  updatedAt: string | null;
}

/** 보낸 항목만 바뀐다. lastResult: null 은 결과 지우기. */
export type StatePatch = Partial<Pick<StageState, 'rosterText' | 'tiers' | 'message' | 'lastResult'>>;
export type StateField = keyof StatePatch;

/** 테이블이 아직 만들어지지 않았다 (supabase/auroradio_schema.sql 미실행). */
export class StoreNotReadyError extends Error {
  constructor() {
    super('auroradio_state table is missing');
    this.name = 'StoreNotReadyError';
  }
}

const MAX_ROSTER_CHARS = 40_000;
const MAX_TIERS = 20;
const MAX_WINNERS = 500;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function cleanTiers(v: unknown): PrizeTier[] | null {
  if (!Array.isArray(v) || v.length > MAX_TIERS) return null;
  const out: PrizeTier[] = [];
  for (const t of v) {
    if (!isRecord(t) || typeof t.name !== 'string') return null;
    // 입력 중인 빈 칸은 숫자가 아닐 수 있다 → 0 으로 둔다 (추첨 때 0명 등급은 빠진다)
    const n = typeof t.count === 'number' && Number.isFinite(t.count) ? Math.floor(t.count) : 0;
    out.push({ name: t.name.slice(0, 40), count: Math.min(500, Math.max(0, n)) });
  }
  return out;
}

function cleanResult(v: unknown): SavedResult | null {
  if (!isRecord(v)) return null;
  if (typeof v.at !== 'string' || Number.isNaN(Date.parse(v.at))) return null;
  const tiers = cleanTiers(v.tiers);
  if (!tiers) return null;
  if (!Array.isArray(v.winners) || v.winners.length > MAX_WINNERS) return null;
  const winners: CreditWinner[] = [];
  for (const w of v.winners) {
    if (!isRecord(w) || typeof w.id !== 'string' || typeof w.name !== 'string' || typeof w.prize !== 'string') return null;
    if (w.note !== undefined && w.note !== null && typeof w.note !== 'string') return null;
    winners.push({
      id: w.id.slice(0, 20),
      name: w.name.slice(0, 30),
      ...(typeof w.note === 'string' && w.note ? { note: w.note.slice(0, 30) } : {}),
      prize: w.prize.slice(0, 20),
    });
  }
  const pool = typeof v.poolSize === 'number' && Number.isFinite(v.poolSize) ? Math.floor(v.poolSize) : -1;
  if (pool < 0 || pool > 100_000) return null;
  return { at: new Date(v.at).toISOString(), tiers, winners, poolSize: pool };
}

/** 요청 본문 검증. 모르는 키는 무시하고, 형식이 틀린 값이 하나라도 있으면 전체를 거절한다. */
export function parseStatePatch(body: unknown): { patch: StatePatch } | { error: string } {
  if (!isRecord(body)) return { error: 'invalid body' };
  const patch: StatePatch = {};
  if ('rosterText' in body) {
    if (typeof body.rosterText !== 'string' || body.rosterText.length > MAX_ROSTER_CHARS) return { error: 'invalid rosterText' };
    patch.rosterText = body.rosterText;
  }
  if ('tiers' in body) {
    const tiers = cleanTiers(body.tiers);
    if (!tiers) return { error: 'invalid tiers' };
    patch.tiers = tiers;
  }
  if ('message' in body) {
    if (typeof body.message !== 'string' || body.message.length > 80) return { error: 'invalid message' };
    patch.message = body.message;
  }
  if ('lastResult' in body) {
    if (body.lastResult === null) patch.lastResult = null;
    else {
      const result = cleanResult(body.lastResult);
      if (!result) return { error: 'invalid lastResult' };
      patch.lastResult = result;
    }
  }
  if (Object.keys(patch).length === 0) return { error: 'empty patch' };
  return { patch };
}

function wrap(error: { code?: string; message?: string }): Error {
  // PGRST205: PostgREST 가 테이블을 찾지 못함 · 42P01: Postgres undefined_table
  if (error.code === 'PGRST205' || error.code === '42P01') return new StoreNotReadyError();
  return new Error(error.message ?? 'auroradio state query failed');
}

/** 저장된 상태. 아직 한 번도 저장하지 않았으면 null. */
export async function loadStageState(sb: SupabaseClient, id: string = MAIN_STATE_ID): Promise<StageState | null> {
  const { data, error } = await sb
    .from(STATE_TABLE)
    .select('roster_text, tiers, message, last_result, updated_at')
    .eq('id', id)
    .maybeSingle();
  if (error) throw wrap(error);
  if (!data) return null;
  return {
    rosterText: typeof data.roster_text === 'string' ? data.roster_text : '',
    tiers: cleanTiers(data.tiers) ?? [],
    message: typeof data.message === 'string' ? data.message : '',
    lastResult: data.last_result ? cleanResult(data.last_result) : null,
    updatedAt: data.updated_at ?? null,
  };
}

/** 보낸 항목만 덮어쓴다 (명단 저장이 결과를, 결과 저장이 명단을 건드리지 않는다). 저장 시각을 돌려준다. */
export async function saveStageState(sb: SupabaseClient, patch: StatePatch, id: string = MAIN_STATE_ID): Promise<string> {
  const updatedAt = new Date().toISOString();
  const row: Record<string, unknown> = { id, updated_at: updatedAt };
  if (patch.rosterText !== undefined) row.roster_text = patch.rosterText;
  if (patch.tiers !== undefined) row.tiers = patch.tiers;
  if (patch.message !== undefined) row.message = patch.message;
  if (patch.lastResult !== undefined) row.last_result = patch.lastResult;
  const { error } = await sb.from(STATE_TABLE).upsert(row, { onConflict: 'id' });
  if (error) throw wrap(error);
  return updatedAt;
}
