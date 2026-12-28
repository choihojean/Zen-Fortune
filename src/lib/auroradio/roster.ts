/**
 * 오로라디오 럭키드로우 — 명단 파싱과 추첨. 순수 함수만 둔다 (UI·저장소와 분리).
 * 추첨 자체는 한가위 이벤트와 같은 로직(crypto 난수, 비복원 추출)을 재사용한다.
 */
import { assignPrizes, type PrizeTier } from '@/lib/chuseok/draw';

export interface RosterEntry {
  id: string;
  name: string;
  /** 선택. "이름, 부서" 또는 탭으로 구분해 적으면 이름 아래 작게 표시된다. */
  note?: string;
}

export interface ParsedRoster {
  entries: RosterEntry[];
  /** 완전히 같은 줄(이름+부서)이 반복되어 제거한 건수. 한 사람이 두 번 들어가 확률이 2배가 되는 것을 막는다. */
  duplicates: number;
}

export interface CreditWinner {
  id: string;
  name: string;
  note?: string;
  prize: string;
}

const CONTROL_RE = /[\u0000-\u0008\u000b-\u001f\u007f]/g;

/** 한 줄에 한 명. 쉼표나 탭 뒤는 부가 정보(부서 등). 빈 줄과 # 으로 시작하는 줄은 무시. */
export function parseRoster(text: string): ParsedRoster {
  const seen = new Set<string>();
  const entries: RosterEntry[] = [];
  let duplicates = 0;
  for (const raw of text.replace(CONTROL_RE, '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const delim = line.includes('\t') ? '\t' : ',';
    const [nameRaw, ...rest] = line.split(delim);
    const name = nameRaw.trim().replace(/\s+/g, ' ').slice(0, 30);
    if (!name) continue;
    const note = rest.join(' ').trim().replace(/\s+/g, ' ').slice(0, 30) || undefined;
    const key = `${name}\u0001${note ?? ''}`;
    if (seen.has(key)) {
      duplicates++;
      continue;
    }
    seen.add(key);
    entries.push({ id: `e${entries.length}`, name, note });
  }
  return { entries, duplicates };
}

export function normalizeTiers(tiers: PrizeTier[]): PrizeTier[] {
  return tiers
    .map((t) => ({ name: t.name.trim().slice(0, 40), count: Math.floor(Number(t.count)) }))
    .filter((t) => Number.isFinite(t.count) && t.count > 0);
}

/** 등급 순서대로 비복원 추출. 앞 등급 당첨자는 뒤 등급에서 빠진다. */
export function drawCredits(entries: RosterEntry[], tiers: PrizeTier[]): CreditWinner[] {
  // 등급 이름이 비어 있거나 겹쳐도 구분되도록 내부 키로 추첨한 뒤 이름을 되돌린다.
  const keyed = tiers.map((t, i) => ({ name: `tier-${i}`, count: t.count }));
  return assignPrizes(entries, keyed).map((a) => ({
    id: a.winner.id,
    name: a.winner.name,
    note: a.winner.note,
    prize: a.prize,
  }));
}
