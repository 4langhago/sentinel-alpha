// 공매 물건 저장/조회 계층
//
// storage.mjs(실거래)와 같은 샤드 구조를 쓰되, **완전히 분리**한다:
//   - Blobs store를 'auctions'로 따로 둔다. 'trades'를 공유하면 한쪽 수집 실패가
//     다른 쪽 index.json을 오염시킨다.
//   - 로컬 파일도 data/auction/ 아래로 네임스페이스를 나눈다.
//
// 실거래와 결정적으로 다른 점이 하나 있다: **물건은 사라진다.**
// 온비드 API는 입찰이 끝난 물건을 더 이상 주지 않으므로, 이번 수집에서 안 보인
// 물건을 지우면 우리도 그 이력을 영구히 잃는다. 그래서 지우는 대신 CLOSED로
// 표시해 남긴다 — 이 스냅샷이 쌓여야 "감정가 대비 낙찰률" 같은, API가 주지 않는
// 지표를 나중에 우리가 갖게 된다.
//
//   auction/index.json          메타 + 시도/시군구별 집계
//   auction/recent.json         전국 진행/예정 물건 (지역 미선택 목록용)
//   auction/deadline.json       마감임박 (입찰 종료 임박순)
//   auction/sido/{시도}.json    시도별
//   auction/sgg/{코드}.json     시군구별 전체

import { isSafeShardKey } from './shardKey.mjs'
import { mapLimit } from './mapLimit.mjs'
import { topList } from './topList.mjs'

const PREFIX = 'auction'
export { PREFIX as AUCTION_PREFIX }

/** 시군구를 동시에 몇 곳씩 합칠지. 메모리에 한꺼번에 올라오는 지역 수이기도 하다. */
const REGION_CONCURRENCY = 8

/**
 * 입찰 종료 시각을 밀리초로. 마감 판정은 반드시 이 값으로 한다.
 *
 * bid_end_at은 온비드 값 그대로 한국 시각(`2026-12-24T10:00:00+09:00`)이고, 현재 시각은
 * toISOString()의 UTC(`…T01:00:00.000Z`)다. 둘을 문자열로 비교하면 오프셋을 무시해
 * 9시간 늦게 마감으로 본다 — 오전 10시에 끝난 물건이 저녁 7시까지 입찰 가능으로 보였다.
 * (저장된 bid_end_at끼리의 정렬은 모두 +09:00이라 문자열 비교로도 맞는다.)
 *
 * @returns {number|null} 비어 있거나 읽을 수 없으면 null — "종료일시를 모른다"로 다룬다.
 */
export function bidEndMs(it) {
  if (!it?.bid_end_at) return null
  const t = Date.parse(it.bid_end_at)
  return Number.isNaN(t) ? null : t
}

/**
 * 물건의 실제 상태를 계산한다.
 *
 * 시군구 샤드에 저장된 status는 그 샤드를 마지막으로 쓴 시점의 값이라,
 * 그 뒤에 입찰이 끝난 물건은 여전히 OPEN으로 남아 있을 수 있다.
 * 마감은 bid_end_at 하나로 판정되는 값이므로 저장 대신 읽을 때 계산한다 —
 * 그래야 하루 수천 건씩 나는 마감 때문에 전국 샤드를 다시 쓰지 않아도 된다.
 *
 * @param {object} it
 * @param {string} [nowIso] 기준 시각(ISO). 테스트에서 고정하기 위해 받는다.
 */
export function effectiveStatus(it, nowIso = new Date().toISOString()) {
  if (!it) return 'CLOSED'
  if (it.status === 'CLOSED') return 'CLOSED'
  const end = bidEndMs(it)
  if (end !== null && end <= Date.parse(nowIso)) return 'CLOSED'
  return it.status || 'OPEN'
}

/** 목록 응답으로 나가기 직전 상태를 최신화한다. 페이지 단위라 비용이 작다. */
export function withEffectiveStatus(items, nowIso = new Date().toISOString()) {
  return items.map((it) => {
    const status = effectiveStatus(it, nowIso)
    return status === it.status ? it : { ...it, status }
  })
}
/**
 * 입찰 종료일시가 없는 물건을 마감으로 판정하기까지의 유예기간.
 * 하루 2회 수집이므로 7일이면 열 번 넘게 재확인할 기회가 있다.
 */
const CLOSED_GRACE_MS = 7 * 24 * 60 * 60 * 1000
/** 전국 목록 샤드 크기 */
export const RECENT_SHARD_LIMIT = 3000
/** 시도 샤드 크기 */
export const SIDO_SHARD_LIMIT = 3000
/** 마감임박 샤드 크기 */
export const DEADLINE_SHARD_LIMIT = 500

/**
 * 전국 목록 샤드를 재산유형 비례로 채운다.
 *
 * 왜 단순 절단이 아닌가: recent.json은 마감임박순 상위 3,000건이었는데,
 * 압류재산은 매각 일정이 뒤쪽에 몰려 상위 3,000건에 거의 들어오지 못했다.
 * 실측(2026-09-05) 전체 80,629건 중 압류재산이 59,792건(74%)인데
 * recent.json에는 0건이었다 — 전국 화면에서 재산유형을 압류재산으로 거르면
 * 조용히 0건이 나왔다. 지역을 고르면 시도 샤드라 정상이었으므로 더 헷갈렸다.
 *
 * 유형별로 전체 비중만큼 자리를 나눠 주고, 각 유형 안에서는 마감임박순으로
 * 앞에서 가져온다. 작은 유형이 0자리로 밀리지 않도록 최소 한 자리를 보장한다.
 */
const RECENT_MIN_PER_DIVISION = 50

const divisionKey = (it) => it.prpt_div || '(미분류)'

export function pickRecent(sortedItems, limit = RECENT_SHARD_LIMIT) {
  if (sortedItems.length <= limit) return sortedItems
  const groups = new Map()
  for (const it of sortedItems) {
    const key = divisionKey(it)
    if (!groups.has(key)) groups.set(key, { total: 0, items: [] })
    const g = groups.get(key)
    g.total++
    g.items.push(it)
  }
  return pickFromGroups(groups, limit)
}

/**
 * @param {Map<string, {total: number, items: object[]}>} groups 재산유형별 전체 건수와
 *   정렬된 앞쪽 물건. items는 limit건까지만 있으면 된다.
 */
function pickFromGroups(groups, limit) {
  const total = [...groups.values()].reduce((n, g) => n + g.total, 0)
  if (total <= limit || groups.size <= 1) {
    return [...groups.values()].flatMap((g) => g.items).sort(byDefault).slice(0, limit)
  }

  // 비중대로 배분하되 유형마다 최소치를 보장한다. 최소치 합이 한도를 넘으면
  // 균등 분배로 물러난다(유형 수가 늘어도 깨지지 않게).
  const minEach = Math.min(RECENT_MIN_PER_DIVISION, Math.floor(limit / groups.size))
  const quota = new Map()
  let assigned = 0
  for (const [key, g] of groups) {
    const want = Math.max(minEach, Math.round((g.total / total) * limit))
    const give = Math.min(want, g.total)
    quota.set(key, give)
    assigned += give
  }
  // 배분 합이 한도를 넘으면 큰 유형부터 비례로 깎는다.
  if (assigned > limit) {
    const scale = limit / assigned
    assigned = 0
    for (const [key, give] of quota) {
      const cut = Math.max(Math.min(give, minEach), Math.floor(give * scale))
      quota.set(key, cut)
      assigned += cut
    }
  }
  // 남는 자리는 아직 안 쓴 물건이 있는 유형에 큰 순서로 채운다.
  const order = [...groups.entries()].sort((a, b) => b[1].total - a[1].total)
  let slack = limit - assigned
  for (const [key, g] of order) {
    if (slack <= 0) break
    const room = g.total - quota.get(key)
    if (room <= 0) continue
    const add = Math.min(room, slack)
    quota.set(key, quota.get(key) + add)
    slack -= add
  }

  const picked = []
  for (const [key, g] of groups) picked.push(...g.items.slice(0, quota.get(key)))
  return picked.sort(byDefault)
}

/** 마감이 임박한 순. 종료일시가 없는 물건은 뒤로 민다. */
const byDeadline = (a, b) => (a.bid_end_at || '9999').localeCompare(b.bid_end_at || '9999')
/** 기본 목록 정렬: 아직 안 끝난 물건 우선, 그 안에서 마감임박순. */
const byDefault = (a, b) => {
  const rank = (it) => (it.status === 'CLOSED' ? 1 : 0)
  return rank(a) - rank(b) || byDeadline(a, b)
}

const median = (nums) => {
  if (!nums.length) return 0
  const s = [...nums].sort((a, b) => a - b)
  const m = s.length >> 1
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2)
}

/**
 * 공매 물건 묶음의 집계.
 *
 * 실거래의 computeStats와 의도적으로 다르다 — 공매 최저입찰가의 중위값은
 * "시세"가 아니다. 경공매에서 의미 있는 지표는 감정가 대비 체감률이므로
 * 그쪽을 중심에 둔다. 진행 중인 물건만 세는 것도 같은 이유다(끝난 물건이
 * 섞이면 "지금 살 수 있는 물건 수"가 아니게 된다).
 */
export function computeAuctionStats(items) {
  const open = items.filter((it) => it.status !== 'CLOSED')
  if (open.length === 0) return { count: 0, open_count: 0, closed_count: items.length - open.length }

  const bids = open.map((it) => it.min_bid_price).filter((v) => v > 0)
  const rates = open.map((it) => it.discount_rate).filter((v) => typeof v === 'number' && v > 0)

  return {
    count: items.length,
    open_count: open.length,
    closed_count: items.length - open.length,
    median_min_bid: median(bids),
    median_appraisal: median(open.map((it) => it.appraisal_price).filter((v) => v > 0)),
    /** 감정가 대비 최저입찰가 비율의 중위값(%). 이 지역이 얼마나 떨어졌는지. */
    median_discount_rate: rates.length ? Math.round(median(rates) * 10) / 10 : 0,
    /** 최저입찰가가 공개된 물건 수. 위 중위값들의 모집단이다(count와 다르다). */
    priced_count: bids.length,
  }
}

/** computeAuctionStats가 쓰는 값만 남긴다. 시도·전국 통계는 중위값이라 모든 물건을 봐야 한다. */
const statFields = ({ status, min_bid_price, discount_rate, appraisal_price }) => ({
  status,
  min_bid_price,
  discount_rate,
  appraisal_price,
})

/**
 * 조회용 샤드를 시군구 하나씩 넣어 가며 만든다.
 *
 * 전국 물건을 한꺼번에 들고 만들다 2026-12-20 압류재산 수집이 메모리 한도(1GB)를 넘겨
 * 저장 직전에 강제 종료됐다. 지역을 하나 넣을 때마다 전국·시도 샤드에 필요한 것만
 * 남기고 버린다.
 * @param {string} nowIso 상태(마감 여부) 판정 기준 시각
 */
function createAuctionShardBuilder(nowIso) {
  const sggStats = {}
  const sidos = new Map() // 시도 → { stats, top }
  const divisions = new Map() // 재산유형 → { total, top }
  const overall = []
  const byDivision = {}
  const byUse = {}
  // 온비드가 "미정"을 2999년으로 적어 보내는 물건이 있다(2026-09-05 실측 87건). 3년 앞을
  // 넘는 종료일시는 실제 일정이 아니라고 보고 마감임박 판정에서만 제외한다.
  const now = Date.now()
  const plausibleEndMax = now + 3 * 365 * 24 * 60 * 60 * 1000
  // 마감임박: 아직 안 끝났고 종료일시가 미래인 물건만. 사용자 체감 가치가 가장 큰 목록이다.
  const deadline = topList(DEADLINE_SHARD_LIMIT, byDeadline)

  return {
    get total() {
      return overall.length
    },

    /**
     * 한 시군구의 전체 물건을 넣고, 저장할 샤드를 돌려받는다.
     *
     * code가 없으면 시군구 코드가 없는 물건(PNU가 빈 건물 물건)이며 orphan.json에
     * **잘라내지 않고** 모아 둔다. 이 샤드가 없으면 시군구 샤드만으로 전체를 되짚을 때
     * 이 물건들을 통째로 잃는다 — 운영에서 70,138건 중 9,186건(13%)이 사라질 뻔했다.
     */
    addRegion(code, regionItems) {
      // 상태를 먼저 최신화한다. 정렬이 "진행 중인 것 먼저, 마감임박순"이라 상태가 낡아
      // 있으면 이미 끝난 물건이 앞자리를 차지해, recent.json이 만료 물건 3,000건으로
      // 채워지고 읽는 쪽에서 걸러낸 뒤 **전국 화면이 0건**이 된다. 실제로 그렇게 됐다.
      const items = withEffectiveStatus(regionItems, nowIso).sort(byDefault)
      if (code) {
        const head = items[0]
        sggStats[code] = {
          code,
          sido: head.sido,
          sgg: head.sgg,
          name: head.region_name,
          total: items.length,
          ...computeAuctionStats(items),
        }
      }
      for (const it of items) {
        const slim = statFields(it)
        overall.push(slim)
        if (it.sido) {
          if (!sidos.has(it.sido)) sidos.set(it.sido, { stats: [], top: topList(SIDO_SHARD_LIMIT, byDefault) })
          const sido = sidos.get(it.sido)
          sido.stats.push(slim)
          sido.top.add(it)
        }
        const key = divisionKey(it)
        if (!divisions.has(key)) divisions.set(key, { total: 0, top: topList(RECENT_SHARD_LIMIT, byDefault) })
        const division = divisions.get(key)
        division.total++
        division.top.add(it)
        const end = bidEndMs(it)
        if (it.status !== 'CLOSED' && end !== null && end > now && end < plausibleEndMax) {
          deadline.add(it)
        }
        if (it.prpt_div) byDivision[it.prpt_div] = (byDivision[it.prpt_div] || 0) + 1
        if (it.use_mcls) byUse[it.use_mcls] = (byUse[it.use_mcls] || 0) + 1
      }
      return { key: `${PREFIX}/${code ? `sgg/${code}` : 'orphan'}.json`, value: { items } }
    },

    /** 시군구를 다 넣은 뒤의 나머지 샤드. index.json이 마지막이다. */
    finish(meta) {
      const out = []
      const sidoStats = {}
      for (const [sido, { stats, top }] of sidos) {
        out.push({ key: `${PREFIX}/sido/${sido}.json`, value: { items: top.get() } })
        sidoStats[sido] = { sido, total: stats.length, ...computeAuctionStats(stats) }
      }
      const groups = new Map([...divisions].map(([key, { total, top }]) => [key, { total, items: top.get() }]))
      out.push({ key: `${PREFIX}/recent.json`, value: { items: pickFromGroups(groups, RECENT_SHARD_LIMIT) } })
      out.push({ key: `${PREFIX}/deadline.json`, value: { items: deadline.get() } })
      out.push({
        key: `${PREFIX}/index.json`,
        value: {
          last_update: meta.last_update,
          source: meta.source,
          stats: meta.stats,
          /**
           * 증분 수집이 "여기까지는 확실히 봤다"고 보증하는 시각.
           * 다음 실행이 이 값에서 겹침을 두고 이어받는다. 시간 예산에 걸려 잘린
           * 실행은 이 값을 전진시키지 않아, 못 본 구간이 조용히 건너뛰어지지 않는다.
           */
          incremental_watermark: meta.incremental_watermark || meta.last_update,
          /**
           * 재산유형별 워터마크. 한 실행이 한 종류만 처리하므로(함수 시간 제한),
           * 종류마다 "어디까지 봤는지"를 따로 남겨야 다음 실행이 이어받을 수 있다.
           */
          division_watermarks: meta.division_watermarks,
          /**
           * 재산유형별 이어받기 페이지. 한 창을 한 번에 못 끝냈을 때 어디서 끊겼는지.
           * 이게 없으면 그 재산유형은 1페이지만 무한 반복해 뒤쪽이 갱신되지 않는다.
           */
          division_cursors: meta.division_cursors || {},
          total_items: overall.length,
          open_items: overall.filter((it) => it.status !== 'CLOSED').length,
          // 전국 집계. 지역을 안 고른 첫 화면의 요약 카드가 이 값을 쓴다 —
          // 없으면 시도/시군구를 고르기 전까지 요약이 전부 "-"로 비어 보인다.
          overall: computeAuctionStats(overall),
          sido: sidoStats,
          sgg: sggStats,
          division_totals: byDivision,
          use_totals: byUse,
          sido_shard_limit: SIDO_SHARD_LIMIT,
          recent_shard_limit: RECENT_SHARD_LIMIT,
        },
      })
      return out
    },
  }
}

/** 시군구 코드별로 묶는다. 코드가 없는 물건은 '' 아래로 간다. */
const groupBySgg = (items) => {
  const groups = new Map([['', []]])
  for (const it of items) {
    const code = it.sgg_code || ''
    if (!groups.has(code)) groups.set(code, [])
    groups.get(code).push(it)
  }
  return groups
}

/**
 * 수집 payload 전체를 조회용 샤드 묶음으로 변환한다 (로컬 수집용).
 * @returns {{ key: string, value: object }[]}
 */
export function buildAuctionShards(payload) {
  const builder = createAuctionShardBuilder(payload.last_update)
  const regions = [...groupBySgg(payload.items)].map(([code, items]) => builder.addRegion(code, items))
  return [...regions, ...builder.finish(payload)]
}

// ── 조회 ──────────────────────────────────────────

let blobStore = null
const getBlobStore = async () => {
  if (blobStore !== null) return blobStore
  try {
    const { getStore } = await import('@netlify/blobs')
    // 실거래('trades')와 다른 스토어. 한쪽 사고가 다른 쪽으로 번지지 않게 한다.
    blobStore = getStore('auctions')
  } catch {
    blobStore = false
  }
  return blobStore
}

/**
 * 샤드 하나를 읽는다. Blobs → 로컬 파일 순.
 * requireExists=true면 Blobs 읽기가 끝내 실패했을 때 null 대신 예외를 던진다 —
 * "정말 없는 것"과 "일시적 실패"를 호출자가 구분해야 기존 데이터를 실수로 지우지 않는다.
 * (storage.mjs의 readShard와 같은 규약이다.)
 */
export async function readAuctionShard(key, { requireExists = false } = {}) {
  const store = await getBlobStore()
  if (store) {
    let lastErr = null
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const v = await store.get(key, { type: 'json' })
        if (v) return v
        lastErr = null
        break
      } catch (e) {
        lastErr = e
        // 간격 없이 세 번 연달아 부르면 같은 순간의 장애에 모두 걸린다.
        if (attempt < 2) await new Promise((r) => setTimeout(r, 200 * 2 ** attempt))
      }
    }
    if (lastErr && requireExists) throw new Error(`공매 샤드 읽기 실패(${key}): ${lastErr.message}`)
  }
  // 로컬 파일 폴백은 키가 사용자 입력에서 왔을 수 있으므로 반드시 검증한다.
  if (!isSafeShardKey(key)) return null
  let raw
  try {
    const { readFile } = await import('node:fs/promises')
    const { fileURLToPath } = await import('node:url')
    const path = fileURLToPath(new URL(`../data/${key}`, import.meta.url))
    raw = await readFile(path, 'utf8')
  } catch {
    // 파일이 없는 것은 정상이다(해당 샤드를 아직 안 만들었을 수 있다).
    return null
  }
  try {
    return JSON.parse(raw)
  } catch (e) {
    // 파싱 실패는 "없음"이 아니다. 조용히 null을 돌려주면 그 샤드에만 있던
    // 물건이 소리 없이 사라진다 — 2026-09-06에 orphan.json이 뒤에 잔해가
    // 붙은 채 발견됐을 때 실제로 이 경로로 10,876건이 없는 것처럼 처리됐다.
    // 시끄럽게 실패해야 유실 대신 오류로 드러난다.
    throw new Error(
      `공매 샤드가 손상됐습니다(${key}): ${e.message} · 길이 ${raw.length.toLocaleString()}자`
    )
  }
}

export const readAuctionIndex = (opts) => readAuctionShard(`${PREFIX}/index.json`, opts)

/** 저장된 전체 물건을 시군구 샤드에서 복원한다. 시군구 샤드는 잘리지 않는다. */
export async function readAllAuctions({ allowIncomplete = false } = {}) {
  const idx = await readAuctionShard(`${PREFIX}/index.json`, { requireExists: true })
  if (!idx?.sgg) return []
  // 샤드 290여 개를 하나씩 읽으면 물건이 늘수록 느려져 함수 시간 제한에 걸린다.
  const lists = await mapLimit(Object.keys(idx.sgg), 16, async (code) => {
    const shard = await readAuctionShard(`${PREFIX}/sgg/${code}.json`, { requireExists: true })
    if (!shard?.items) throw new Error(`공매 시군구 샤드 누락: ${PREFIX}/sgg/${code}.json`)
    return shard.items
  })
  const all = lists.flat()
  // 시군구 코드가 없는 물건은 시군구 샤드에 없다. 전용 샤드에서 통째로 되찾는다.
  // 이 샤드가 아직 없는(옛 데이터) 경우에만 recent.json으로 부분 복구한다 —
  // recent는 3,000건으로 잘려 있어 완전하지 않으므로 폴백일 뿐이다.
  const orphan = await readAuctionShard(`${PREFIX}/orphan.json`, { requireExists: true })
  if (orphan?.items) {
    for (const it of orphan.items) all.push(it)
  } else {
    const recent = await readAuctionShard(`${PREFIX}/recent.json`, { requireExists: true })
    for (const it of recent?.items || []) if (!it.sgg_code) all.push(it)
  }

  // 복원 결과가 인덱스가 말하는 총량보다 크게 모자라면, 어딘가를 잃은 것이다.
  // 이대로 병합하면 그 차이만큼 저장에서 사라지므로 호출자가 중단하게 한다.
  // (축소 가드가 최후 방어선이지만, 여기서 원인을 이름 붙여 알려주는 편이 낫다.)
  const expected = idx.total_items || 0
  if (!allowIncomplete && expected > 0 && all.length < expected * 0.98) {
    throw new Error(
      `공매 데이터 복원 부족: 인덱스 ${expected.toLocaleString()}건 중 ${all.length.toLocaleString()}건만 읽었습니다` +
        `${orphan?.items ? '' : ' (orphan 샤드 없음 — 전량 수집으로 한 번 재생성해야 합니다)'}`
    )
  }
  return all
}

/**
 * 이번 수집분을 저장된 기존 물건과 합친다.
 *
 * 실거래의 mergeItems와 갈라지는 지점이 여기다: 이번 수집에서 **안 보인** 물건은
 * 지우지 않고 status를 CLOSED로 바꿔 남긴다. 온비드가 끝난 물건을 더 이상 주지
 * 않으므로, 지우면 그 이력이 영구히 사라진다.
 *
 * @param {Set<string>} seenIds 이번 수집에서 실제로 본 id
 * @returns {{items: object[], reopened: number, closed: number}}
 */
export function mergeAuctions(existing, incoming, seenIds, seenAt) {
  const map = new Map()
  for (const it of existing) map.set(it.id, it)
  // seenAt은 UTC(Z)이고 bid_end_at은 +09:00이라 문자열로 비교하면 안 된다(bidEndMs 참고).
  const seenMs = Date.parse(seenAt)

  let closed = 0
  // 이번 병합으로 내용이 바뀐 시도. 증분 저장에서 이 시도의 샤드만 다시 쓴다.
  const touchedSidos = new Set()
  for (const [id, old] of map) {
    if (seenIds.has(id)) continue
    if (old.status === 'CLOSED') continue
    // "이번에 안 보였다"만으로 마감 처리하면 안 된다. 호출 예산이 떨어져 그 물건까지
    // 못 간 경우와 구분되지 않기 때문이다 — 실제로 예산을 줄여 돌리면 멀쩡히 입찰
    // 중인 물건 수천 건이 한꺼번에 마감으로 바뀐다.
    // 입찰 종료일시가 이미 지난 물건만 마감으로 본다. 아직 미래인데 안 보인 것은
    // 이번 수집이 거기까지 못 간 것으로 보고 그대로 둔다(다음 실행에서 다시 확인된다).
    //
    // bid_end_at이 비어 있으면(또는 읽을 수 없으면) 마감 여부를 판단할 근거가 없다. 이때
    // 마감으로 처리하면 위에서 막으려던 오마감이 이 물건들에서만 그대로 재현된다. 대신
    // 유예기간을 둔다 — CLOSED_GRACE_MS 동안 한 번도 다시 안 보이면 그때 닫는다. 그 사이
    // 한 번이라도 보이면 last_seen_at이 갱신되어 유예가 초기화된다.
    //
    // 아래 조건은 "닫을 근거가 확인될 때만 닫는다"로 쓴다(`!(… >= …)`). seenAt을 읽을 수
    // 없으면 비교가 모두 거짓(NaN)이 되는데, `end > seenMs` 꼴로 쓰면 그때 진행 중인 물건이
    // 전부 마감으로 넘어간다.
    const end = bidEndMs(old)
    if (end !== null) {
      if (!(end <= seenMs)) continue
    } else {
      const lastSeen = Date.parse(old.last_seen_at || old.first_seen_at || '')
      const elapsed = Number.isNaN(lastSeen) ? 0 : seenMs - lastSeen
      if (!(elapsed >= CLOSED_GRACE_MS)) continue
    }
    // 마지막으로 본 시각(last_seen_at)은 그대로 두어 "우리가 언제까지 확인했는지"가
    // 화면에 정직하게 남게 한다.
    map.set(id, { ...old, status: 'CLOSED', closed_detected_at: seenAt })
    closed++
  }

  for (const it of incoming) {
    const old = map.get(it.id)
    // first_seen_at은 처음 본 시각을 지켜야 하므로 기존 값을 유지한다.
    map.set(it.id, old ? { ...it, first_seen_at: old.first_seen_at || it.first_seen_at } : it)
    if (it.sido) touchedSidos.add(it.sido)
    // 시도가 바뀐 경우(드물지만 원본 정정) 옛 시도 샤드에서도 빼야 한다.
    if (old?.sido && old.sido !== it.sido) touchedSidos.add(old.sido)
  }

  return { items: [...map.values()].sort(byDefault), closed, touchedSidos }
}

/**
 * 저장 직전 병합. 기존 데이터를 온전히 읽지 못하면 null을 반환해
 * 호출자가 이번 저장을 통째로 건너뛰게 한다(부분 저장이 유실보다 위험하다).
 */
export async function mergeAuctionsWithStored(
  payload,
  seenIds,
  seenAt,
  log = () => {},
  { allowIncomplete = false } = {}
) {
  let existing
  try {
    // allowIncomplete는 **전량 수집으로 부트스트랩할 때만** 쓴다.
    // orphan 샤드가 없던 시절의 데이터에서는 복원이 항상 부족하게 나와,
    // 그 샤드를 만들려면 저장이 필요한데 저장은 복원 검사에 막히는 순환이 생긴다.
    // 이번 payload가 전량이라면 기존을 완전히 못 읽어도 손실이 없다.
    existing = await readAllAuctions({ allowIncomplete })
  } catch (e) {
    log(`기존 공매 데이터를 온전히 읽지 못해 이번 저장을 건너뜁니다(기존 보존): ${e.message}`)
    return null
  }
  if (existing.length === 0) return payload

  const { items, closed } = mergeAuctions(existing, payload.items, seenIds, seenAt)
  log(
    `기존 ${existing.length.toLocaleString()}건과 병합 → ${items.length.toLocaleString()}건 ` +
      `(신규 ${(items.length - existing.length).toLocaleString()}건, 마감 처리 ${closed}건)`
  )
  return { ...payload, items }
}

/**
 * 이번 수집분을 저장된 기존 물건과 합쳐 저장한다.
 *
 * 시군구를 하나씩 읽고 → 합치고 → 쓰고 → 버린다(createAuctionShardBuilder 참고).
 * 하나라도 읽지 못하면 던진다. index.json은 마지막에 쓰므로 그때까지 서비스와 수집
 * 진행 기록(워터마크·커서)은 이전 상태 그대로고, 다음 실행이 같은 구간을 다시 받는다.
 *
 * 지역이 바뀐 물건은 **새 지역에 모두 쓴 뒤에야** 옛 지역에서 뺀다. 반대로 하면 그 사이
 * 실행이 끊겼을 때 어느 샤드에도 없게 되고, 온비드가 끝난 물건은 다시 주지 않으므로
 * 영영 잃는다. 끊기면 중복이 남는데, 중복은 다음 실행이 알아보고 걷어 낸다.
 *
 * @param {object} payload items와 index.json에 남길 메타데이터
 * @param {Set<string>} seenIds 이번 수집에서 실제로 본 id
 * @param {boolean} [opts.rewriteAll] 바뀌지 않은 지역까지 모두 다시 쓴다(어긋난 저장소 복구용)
 * @returns {Promise<{shards: number, total: number, closed: number}>}
 */
export async function mergeAndSaveAuctions(store, payload, seenIds, { rewriteAll = false, log = () => {} } = {}) {
  const seenAt = payload.last_update
  const prev = await readAuctionShard(`${PREFIX}/index.json`, { requireExists: true })
  const registered = new Set(Object.keys(prev?.sgg || {}))
  const incoming = groupBySgg(payload.items)
  const newCodeOf = new Map(payload.items.map((it) => [it.id, it.sgg_code || '']))

  const orphanKey = `${PREFIX}/orphan.json`
  const orphan = await readAuctionShard(orphanKey, { requireExists: true })
  // 없는 채로 저장하면 시군구 코드가 없는 물건 1만여 건이 조용히 사라진다.
  if (prev && !orphan?.items) throw new Error(`공매 샤드 누락: ${orphanKey}`)

  const builder = createAuctionShardBuilder(seenAt)
  const touchedSidos = new Set()
  const storedIds = new Set()
  /** 물건이 빠져나간 샤드. 나머지를 다 쓴 뒤에 쓴다. */
  const shrunk = []
  // 지역이 바뀐 물건의 처음 본 시각. 코드가 없던 물건에 코드가 생기는 경우가 가장 흔해 미리
  // 채운다. (시군구끼리 옮겨 간 물건은 새 지역이 먼저 처리되면 이번 시각으로 바뀐다.)
  const firstSeen = new Map((orphan?.items || []).map((it) => [it.id, it.first_seen_at]))
  let closed = 0
  let written = 0

  const mergeRegion = async (code) => {
    const key = code ? `${PREFIX}/sgg/${code}.json` : orphanKey
    const stored = code ? await readAuctionShard(key, { requireExists: true }) : orphan
    if (!stored?.items && registered.has(code)) throw new Error(`공매 시군구 샤드 누락: ${key}`)

    const stay = []
    const leave = []
    for (const it of stored?.items || []) {
      const duplicate = storedIds.has(it.id)
      storedIds.add(it.id)
      // 이번에 받은 물건은 받은 지역에만, 나머지는 먼저 나온 지역에만 남긴다.
      const belongs = newCodeOf.has(it.id) ? newCodeOf.get(it.id) === code : !duplicate
      ;(belongs ? stay : leave).push(it)
    }
    for (const it of leave) {
      firstSeen.set(it.id, it.first_seen_at)
      touchedSidos.add(it.sido)
    }
    const fresh = (incoming.get(code) || []).map((it) =>
      firstSeen.get(it.id) ? { ...it, first_seen_at: firstSeen.get(it.id) } : it
    )
    if (code && stay.length + leave.length + fresh.length === 0) return

    const merged = mergeAuctions(stay, fresh, seenIds, seenAt)
    closed += merged.closed
    for (const sido of merged.touchedSidos) touchedSidos.add(sido)
    const shard =
      code && merged.items.length === 0 ? { key, value: { items: [] } } : builder.addRegion(code, merged.items)

    // 마감으로만 바뀐 지역은 쓰지 않는다. 읽는 쪽이 effectiveStatus()로 계산하기 때문이다.
    // 여기서 쓰면 하루 수천 건씩 나는 마감이 전국 샤드를 매번 다시 쓰게 만든다.
    if (leave.length > 0) shrunk.push(shard)
    if (fresh.length > 0 || rewriteAll || !stored) {
      await store.setJSON(key, leave.length > 0 ? { items: [...shard.value.items, ...leave] } : shard.value)
      written++
    }
  }
  const codes = new Set([...registered, ...incoming.keys()])
  codes.delete('')
  await mapLimit([...codes], REGION_CONCURRENCY, mergeRegion)
  // 코드가 없는 물건은 마지막에. 같은 물건이 시군구 샤드에도 있으면 그쪽이 맞다.
  await mergeRegion('')
  const before = storedIds.size

  // 이번 저장이 기존보다 데이터를 줄이면 막는다. 어딘가를 못 읽은 것이고, 그대로
  // index를 쓰면 그만큼 서비스에서 사라진다.
  const prevTotal = prev?.total_items || 0
  if (prevTotal > builder.total) {
    throw new Error(
      `저장 거부: 기존 ${prevTotal.toLocaleString()}건 → 이번 ${builder.total.toLocaleString()}건으로 줄어듭니다.`
    )
  }
  log(
    `기존 ${before.toLocaleString()}건과 병합 → ${builder.total.toLocaleString()}건 ` +
      `(신규 ${(builder.total - before).toLocaleString()}건, 마감 처리 ${closed}건)`
  )

  const shards = builder.finish(payload)
  const indexShard = shards.pop()

  // 처음 나온 지역으로 옮겨 간 물건은 index에 그 지역이 있어야 다음 실행이 찾는다. 옛 지역에서
  // 빼기 전에 지역만 먼저 올린다(건수·워터마크·커서는 이전 값 그대로 둔다).
  if (prev && shrunk.length > 0 && [...codes].some((code) => !registered.has(code))) {
    await store.setJSON(indexShard.key, { ...prev, sgg: { ...indexShard.value.sgg, ...prev.sgg } })
  }
  await mapLimit(shrunk, REGION_CONCURRENCY, ({ key, value }) => store.setJSON(key, value))

  // 시도 샤드는 3MB씩이라 바뀐 시도만 쓴다. recent/deadline은 전국 집계라 항상 쓴다.
  const sidoPrefix = `${PREFIX}/sido/`
  const targets = shards.filter(
    ({ key }) =>
      rewriteAll || !key.startsWith(sidoPrefix) || touchedSidos.has(key.slice(sidoPrefix.length, -'.json'.length))
  )
  await mapLimit(targets, REGION_CONCURRENCY, ({ key, value }) => store.setJSON(key, value))
  await store.setJSON(indexShard.key, indexShard.value)
  return { shards: written + shrunk.length + targets.length + 1, total: builder.total, closed }
}
