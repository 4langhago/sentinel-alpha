// 수집 결과 저장/조회 계층
//
// 10만 건(49MB)을 한 파일에 두면 요청마다 전체를 파싱해 1.5초가 걸린다.
// 조회 패턴에 맞춰 잘게 쪼개고 통계는 미리 계산해 둔다.
//
//   index.json            메타데이터 + 시도/시군구별 사전 계산 통계 (수십 KB)
//   recent.json           전국 최신 거래 (지역 미선택 목록용)
//   sido/{시도}.json       시도별 최신 거래 (시도만 선택했을 때)
//   sgg/{코드}.json        시군구별 전체 거래 (가장 정확한 조회 단위, 최대 ~2MB)
//   type/{종목}.json       아파트를 뺀 종목별 전국 최신 거래 (상가·토지·오피스텔 조회용)
//   complex-index.json    단지명 → 시군구코드 (단지 상세 조회용)
//
// 조회는 Netlify Blobs를 먼저 보고, 없으면 로컬 수집 파일로 폴백한다.

import { isSafeShardKey } from './shardKey.mjs'
import { mapLimit } from './mapLimit.mjs'
import { topList } from './topList.mjs'
import { findSggByCode } from './regionCodes.mjs'

/** Blobs 동시 읽기·쓰기 수. 샤드 100여 개를 하나씩 처리하면 그것만으로 수십 초가 걸린다. */
const BLOB_CONCURRENCY = 16
/** 시군구를 동시에 몇 곳씩 합칠지. 메모리에 한꺼번에 올라오는 지역 수이기도 하다. */
const REGION_CONCURRENCY = 8

/** 시도 샤드에 담을 최신 거래 수 (약 2MB) */
export const SIDO_SHARD_LIMIT = 4000
/** 전국 최신 샤드 크기 */
export const RECENT_SHARD_LIMIT = 3000
/**
 * 종목별 전국 샤드 크기.
 *
 * recent.json은 날짜 내림차순 상위 N건이라 물량이 압도적인 아파트가 독식한다.
 * 실제로 3,000건 안에 상가는 50건뿐이라, 지역을 안 고르고 "상가"를 누르면
 * 거의 빈 화면이 나왔다. 더 나쁜 건 서울 전체(4,000건)에서 상가가 72건인데
 * 강남구 하나만 고르면 142건이 나오는 역전 — 범위를 좁혔더니 결과가 늘어나므로
 * 사용자에겐 고장으로 보인다.
 * 아파트를 뺀 종목은 전체 물량이 작아(상가 3.6천·토지 12.7천·오피스텔 3.1천)
 * 종목별 샤드를 따로 두면 파일을 크게 늘리지 않고 전국·시도 조회가 정상화된다.
 */
export const TYPE_SHARD_LIMIT = 15000
/** 종목별 샤드를 따로 두는 종목. 아파트는 물량이 커서 recent/sido 샤드로 충분하다. */
export const TYPE_SHARD_TYPES = ['OFFICETEL', 'COMMERCIAL', 'LAND']
/** "단지" 개념이 실재해 단지 상세로 묶어도 되는 종목. 상가·토지는 필지 단위라 제외된다. */
export const COMPLEX_TYPES = ['APARTMENT', 'OFFICETEL']
/** 평당가 통계에 넣을 토지 최소 면적(㎡). 이보다 작은 자투리 필지는 단가가 튄다. */
export const MIN_LAND_AREA_FOR_UNIT_PRICE = 10

/** 월별 중위 평당가 추이. 지분거래·면적 0을 이미 뺀 목록을 받는다. */
function monthlyTrend(unitPriceItems) {
  const byMonth = new Map()
  for (const it of unitPriceItems) {
    const ym = it.deal_date.slice(0, 7)
    if (!byMonth.has(ym)) byMonth.set(ym, [])
    byMonth.get(ym).push(it.price_per_pyeong)
  }
  return [...byMonth.entries()]
    .map(([month, vals]) => ({ month, count: vals.length, median_per_pyeong: median(vals) }))
    .sort((a, b) => a.month.localeCompare(b.month))
}

// Math.min(...배열)은 원소가 12만 개쯤 되면 스택이 넘쳐 던진다.
const minOf = (nums) => nums.reduce((a, b) => Math.min(a, b))
const maxOf = (nums) => nums.reduce((a, b) => Math.max(a, b))

const median = (nums) => {
  if (!nums.length) return 0
  const s = [...nums].sort((a, b) => a - b)
  const m = s.length >> 1
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2)
}

/**
 * 거래 목록에서 통계 + 월별 중위 평당가 추이를 계산한다.
 * dealType을 주면 그 거래유형만 집계한다(기본은 매매 — 평당가·중위가가
 * 매매에서만 의미가 있어서다). 전월세를 고르면 count는 전월세 건수가,
 * median_price는 보증금 중위값이 된다 — 화면이 "전세/월세 보증금 중위"로
 * 라벨을 바꿔야 한다는 뜻이지 계산이 틀렸다는 뜻은 아니다.
 */
export function computeStats(items, dealType = 'TRADE') {
  const trades = items.filter((it) => it.deal_type === dealType)
  if (trades.length === 0) return { count: 0 }

  const prices = trades.map((it) => it.price)

  // 지분 거래는 일부 지분만 사고판 것이라 면적당 단가가 실제 시세와 크게 다르다.
  // 거래 목록에는 남기되 평당가 통계에서는 뺀다.
  //
  // 토지의 10㎡ 미만 자투리 필지(도로 편입분·경계 정리분 등)도 같은 이유로 뺀다.
  // 면적이 워낙 작아 평당가가 튄다 — 이 구간의 중위 평당가는 208만원으로 정상
  // 필지(25만원)의 8배이고, 4.2%밖에 안 되는데도 토지 중위 평당가를 7% 밀어올렸다.
  // 거래 목록에는 그대로 남으므로 사용자가 개별 거래를 못 보는 일은 없다.
  const forUnitPrice = trades.filter(
    (it) =>
      !it.share_deal &&
      it.price_per_pyeong > 0 &&
      !(it.property_type === 'LAND' && it.area < MIN_LAND_AREA_FOR_UNIT_PRICE)
  )
  const perPyeong = forUnitPrice.map((it) => it.price_per_pyeong)

  // 종목별 통계는 평당가만이 아니라 가격 지표 전체가 필요하므로 거래 자체를 모은다.
  const tradesByProperty = new Map()
  for (const it of trades) {
    const pt = it.property_type || 'UNKNOWN'
    if (!tradesByProperty.has(pt)) tradesByProperty.set(pt, [])
    tradesByProperty.get(pt).push(it)
  }

  return {
    count: trades.length,
    median_price: median(prices),
    avg_price: Math.round(prices.reduce((a, b) => a + b, 0) / prices.length),
    min_price: minOf(prices),
    max_price: maxOf(prices),
    median_per_pyeong: median(perPyeong),
    /**
     * 평당가 통계의 모집단 크기. count(전체 매매 건수)와 다르다.
     * 지분 거래와 면적 0인 건이 빠지기 때문이며, 여러 지역 통계를 합칠 때
     * median_per_pyeong의 가중치로는 반드시 이 값을 써야 한다.
     */
    unit_price_count: perPyeong.length,
    /**
     * 종목별 통계 전체. 아파트·오피스텔·상가·토지는 가격대와 평당가 스케일이
     * 서로 달라 한 덩어리로 중위값을 내면 지역 시세가 왜곡된다.
     * 화면이 종목을 고르면 요약 카드가 이 값을 그대로 쓴다.
     *
     * count는 해당 종목의 매매 건수, median_per_pyeong의 모집단은 지분거래·
     * 면적 0을 뺀 unit_price_count다(둘이 다르므로 가중치로 섞지 말 것).
     */
    per_property: Object.fromEntries(
      [...tradesByProperty.entries()].map(([type, list]) => {
        const p = list.map((it) => it.price)
        const u = list.filter((it) => !it.share_deal && it.price_per_pyeong > 0)
        const up = u.map((it) => it.price_per_pyeong)
        return [
          type,
          {
            count: list.length,
            median_price: median(p),
            avg_price: Math.round(p.reduce((a, b) => a + b, 0) / p.length),
            min_price: minOf(p),
            max_price: maxOf(p),
            median_per_pyeong: median(up),
            unit_price_count: up.length,
            trend: monthlyTrend(u),
          },
        ]
      })
    ),
    trend: monthlyTrend(forUnitPrice),
  }
}

const byDateDesc = (a, b) => b.deal_date.localeCompare(a.deal_date)

/** 지역 이름은 코드표를 따른다. 코드표의 이름을 고치면 이미 저장된 거래에도 반영된다. */
const withRegionName = (it) => {
  const s = findSggByCode(it.sgg_code)
  return !s || s.name === it.region_name ? it : { ...it, sido: s.sido, sgg: s.sgg, region_name: s.name }
}

/** computeStats가 쓰는 값만 남긴다. 시도 통계는 시도 전체의 중위값이라 모든 거래를 봐야 한다. */
const statFields = ({ deal_type, deal_date, price, price_per_pyeong, share_deal, property_type, area }) => ({
  deal_type,
  deal_date,
  price,
  price_per_pyeong,
  share_deal,
  property_type,
  area,
})

/**
 * 조회용 샤드를 시군구 하나씩 넣어 가며 만든다.
 *
 * 전국 거래를 한꺼번에 들고 만들면 데이터가 쌓이는 만큼 메모리를 쓴다. 전국·시도
 * 샤드는 최신 N건만 필요하므로, 지역을 하나 넣을 때마다 필요한 것만 남기고 버린다.
 */
function createShardBuilder() {
  const sggStats = {}
  const sidos = new Map() // 시도 → { total, trades, top }
  const typeTops = new Map() // '종목' 또는 '종목-시도' → topList
  const typeTotals = {}
  const complexCount = new Map()
  const recent = topList(RECENT_SHARD_LIMIT, byDateDesc)
  let total = 0

  const typeTop = (key) => {
    if (!typeTops.has(key)) typeTops.set(key, topList(TYPE_SHARD_LIMIT, byDateDesc))
    return typeTops.get(key)
  }
  // 아직 거래가 없는 종목도 빈 샤드를 만든다. 없으면 조회가 "샤드 없음"으로 읽는다.
  for (const type of TYPE_SHARD_TYPES) typeTop(type)

  return {
    get total() {
      return total
    },

    /** 한 시군구의 전체 거래를 넣고, 저장할 시군구 샤드를 돌려받는다. */
    addRegion(code, regionItems) {
      const items = regionItems.map(withRegionName).sort(byDateDesc)
      const head = items[0]
      sggStats[code] = {
        code,
        sido: head.sido,
        sgg: head.sgg,
        name: head.region_name,
        total: items.length,
        ...computeStats(items),
      }
      total += items.length

      for (const it of items) {
        if (!sidos.has(it.sido)) sidos.set(it.sido, { total: 0, trades: [], top: topList(SIDO_SHARD_LIMIT, byDateDesc) })
        const sido = sidos.get(it.sido)
        sido.total++
        if (it.deal_type === 'TRADE') sido.trades.push(statFields(it))
        sido.top.add(it)
        recent.add(it)

        // 종목별 전국 샤드 (아파트 제외). 상가·토지·오피스텔이 아파트 물량에 밀려
        // 전국·시도 조회에서 사라지던 문제를 막는다.
        typeTotals[it.property_type] = (typeTotals[it.property_type] || 0) + 1
        if (TYPE_SHARD_TYPES.includes(it.property_type)) {
          typeTop(it.property_type).add(it)
          // 시도별 종목 샤드. 상가·토지·오피스텔 조회는 대부분 시도를 먼저 고르고
          // 시작하는데, 그때마다 전국 샤드를 통째로 읽어 대부분을 버리는 건 낭비다
          // (토지 전국 샤드는 6.8MB인데 서울만 필요하면 그중 15%뿐이다).
          typeTop(`${it.property_type}-${it.sido}`).add(it)
        }

        // 단지명 → 시군구코드 (동명 단지는 거래가 많은 쪽을 대표로)
        //
        // 상가·토지는 단지 개념이 없어 name이 "청운동 9*"처럼 국토부가 끝자리를 가린
        // 지번이다. 이걸 키로 쓰면 서로 다른 필지가 한 "단지"로 병합된다 — 실제로
        // 마스킹된 키 5,091개 중 1,001개가 서로 다른 시군구로 동시에 매핑됐다
        // (예: "신당동 3**" → 서울 중구 + 충남 아산). 단지 상세에 무관한 거래 이력이
        // 섞여 보이므로 아파트·오피스텔만 인덱싱한다.
        if (COMPLEX_TYPES.includes(it.property_type)) {
          if (!complexCount.has(it.name)) complexCount.set(it.name, new Map())
          const m = complexCount.get(it.name)
          m.set(code, (m.get(code) || 0) + 1)
        }
      }
      return { key: `sgg/${code}.json`, value: { items } }
    },

    /** 시군구를 다 넣은 뒤의 나머지 샤드. index.json이 마지막이다. */
    finish(meta) {
      const out = []
      const sidoStats = {}
      for (const [sido, { total: n, trades, top }] of sidos) {
        out.push({ key: `sido/${sido}.json`, value: { items: top.get() } })
        sidoStats[sido] = { sido, total: n, ...computeStats(trades) }
      }
      out.push({ key: 'recent.json', value: { items: recent.get() } })
      for (const [key, top] of typeTops) out.push({ key: `type/${key}.json`, value: { items: top.get() } })

      const complexIndex = {}
      for (const [name, m] of complexCount) {
        complexIndex[name] = [...m.entries()].sort((a, b) => b[1] - a[1]).map(([code]) => code)
      }
      out.push({ key: 'complex-index.json', value: complexIndex })

      out.push({
        key: 'index.json',
        value: {
          last_update: meta.last_update,
          source: meta.source,
          months: meta.months,
          stats: meta.stats,
          total_items: total,
          sido: sidoStats,
          sgg: sggStats,
          sido_shard_limit: SIDO_SHARD_LIMIT,
          recent_shard_limit: RECENT_SHARD_LIMIT,
          type_shard_limit: TYPE_SHARD_LIMIT,
          /** 종목별 전체 보유 건수. 화면이 "이 종목 N건 중 일부만 검색했다"를 말할 때 쓴다. */
          type_totals: typeTotals,
          /** 시군구별 수집 진행 기록 (progressFrom 참고) */
          sgg_progress: meta.sgg_progress,
        },
      })
      return out
    },
  }
}

/** 시군구 코드별로 묶는다. */
const groupBySgg = (items) => {
  const groups = new Map()
  for (const it of items) {
    if (!groups.has(it.sgg_code)) groups.set(it.sgg_code, [])
    groups.get(it.sgg_code).push(it)
  }
  return groups
}

/**
 * 수집 payload 전체를 조회용 샤드 묶음으로 변환한다 (로컬 수집용).
 * @returns {{ key: string, value: object }[]} 저장할 키/값 목록
 */
export function buildShards(payload) {
  const builder = createShardBuilder()
  const regions = [...groupBySgg(payload.items)].map(([code, items]) => builder.addRegion(code, items))
  return [...regions, ...builder.finish(payload)]
}

// ── 조회 ──────────────────────────────────────────

const STALE_MS = 7 * 24 * 60 * 60 * 1000

let blobStore = null
const getBlobStore = async () => {
  if (blobStore !== null) return blobStore
  try {
    const { getStore } = await import('@netlify/blobs')
    blobStore = getStore('trades')
  } catch {
    blobStore = false
  }
  return blobStore
}

/**
 * 샤드 하나를 읽는다. Blobs → 로컬 파일 순.
 *
 * Blobs 읽기가 일시적으로 실패하면 최대 2회 재시도한다. 여기서 실패를
 * 조용히 삼키고 null을 반환하면, 이 샤드가 정말로 없는 것인지 일시적
 * 네트워크 문제인지 호출자가 구분할 수 없다. readAllItems()처럼 "존재해야
 * 하는" 샤드를 순회하는 코드는 이 차이를 알아야 저장된 데이터를 실수로
 * 지우지 않는다. requireExists=true면 Blobs 읽기가 끝내 실패했을 때
 * null 대신 예외를 던진다 (로컬 파일 폴백은 여전히 시도한다 — 로컬 개발
 * 환경에는 Blobs 자체가 없는 게 정상이라 이 경로는 실패로 치지 않는다).
 */
export async function readShard(key, { requireExists = false } = {}) {
  const store = await getBlobStore()
  if (store) {
    let lastErr = null
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const v = await store.get(key, { type: 'json' })
        if (v) return v
        lastErr = null // 정상 응답인데 값이 없음(진짜로 없는 키) — 재시도 의미 없음
        break
      } catch (e) {
        lastErr = e
        // 간격 없이 세 번 연달아 부르면 같은 순간의 장애에 모두 걸린다.
        if (attempt < 2) await new Promise((r) => setTimeout(r, 200 * 2 ** attempt))
      }
    }
    if (lastErr && requireExists) {
      throw new Error(`샤드 읽기 실패(${key}): ${lastErr.message}`)
    }
  }
  // 로컬 파일 폴백은 키가 사용자 입력에서 왔을 수 있으므로 반드시 검증한다.
  // (Blobs는 키를 경로로 해석하지 않아 탈출이 불가능하지만, 파일 읽기는 가능하다.)
  if (!isSafeShardKey(key)) return null
  try {
    const { readFile } = await import('node:fs/promises')
    const { fileURLToPath } = await import('node:url')
    const path = fileURLToPath(new URL(`../data/${key}`, import.meta.url))
    return JSON.parse(await readFile(path, 'utf8'))
  } catch {
    return null
  }
}

/**
 * 저장된 전체 거래를 시군구 샤드에서 되짚어 복원한다.
 * 시군구 샤드는 잘라내지 않고 전부 담고 있으므로 여기서 원본 전체가 나온다.
 * 일부 지역만 추가 수집할 때 기존 데이터를 잃지 않고 병합하는 데 쓴다.
 *
 * index.json에 등록된 시군구 샤드는 전부 읽혀야 한다. 하나라도 읽기가
 * 끝내 실패하면(일시적 네트워크 문제 등) 예외를 던져 호출자가 이 결과를
 * "전체"로 오인해 나머지 지역을 지워버리지 않게 한다.
 * (readShard의 requireExists 옵션으로 이 실패/누락을 구분한다.)
 */
export async function readAllItems() {
  const idx = await readShard('index.json', { requireExists: true })
  if (!idx?.sgg) return []
  const lists = await mapLimit(Object.keys(idx.sgg), BLOB_CONCURRENCY, async (code) => {
    const shard = await readShard(`sgg/${code}.json`, { requireExists: true })
    if (!shard?.items) throw new Error(`시군구 샤드 누락: sgg/${code}.json`)
    return shard.items
  })
  return lists.flat()
}

/**
 * 시군구별 수집 진행 기록을 꺼낸다.
 *   done  마지막으로 빠짐없이 다 받은 시각. 어느 달부터 다시 받을지를 정한다.
 *   tried 마지막으로 시도한 시각. 다음 차례를 정한다.
 *
 * 이 기록이 없던 시절의 인덱스라면, 갖고 있는 시군구 모두를 인덱스의 마지막 갱신
 * 시각으로 본다. 그래야 중단 이후 빈 달을 monthsToCover가 거슬러 채운다.
 * 인덱스에 없는 시군구는 빠지며, "한 번도 안 받은 곳"으로 맨 먼저 수집된다.
 */
export function progressFrom(index) {
  if (index?.sgg_progress) return { ...index.sgg_progress }
  const at = index?.last_update
  return Object.fromEntries(Object.keys(index?.sgg || {}).map((code) => [code, { done: at, tried: at }]))
}

/** id 기준으로 두 목록을 병합한다. 새 데이터가 기존 것을 덮어쓴다. */
export function mergeItems(existing, incoming) {
  const map = new Map()
  for (const it of existing) map.set(it.id, it)
  for (const it of incoming) map.set(it.id, it)
  return [...map.values()].sort(byDateDesc)
}

/**
 * 이번 수집분을 저장된 기존 거래와 합쳐 저장한다.
 *
 * 한 번의 수집은 호출 예산 때문에 전국을 다 돌지 못하므로 반드시 기존 데이터와
 * 합친다. 시군구를 하나씩 읽고 → 합치고 → 쓰고 → 버린다. 전국을 한꺼번에 올리던
 * 방식은 2026-12-20 공매에서 메모리 한도(1GB)를 넘겨 저장 직전에 강제 종료됐다.
 *
 * 하나라도 읽지 못하면 던진다. index.json은 모두 끝난 뒤 마지막에 쓰므로 그때까지
 * 서비스와 진행 기록은 이전 상태 그대로다. 먼저 쓴 시군구 샤드는 기존 거래에
 * 새 거래를 더한 것이라 남아 있어도 잃는 것이 없다.
 *
 * @param {object} payload items와 index.json에 남길 메타데이터
 * @param {{code: string}[]} [opts.allCodes] index에 없더라도 샤드가 남아 있는지 확인할
 *   시군구. index가 한 번 불완전하게 덮이면 그 지역은 이후 모든 병합에서 빠진다 — 실제로
 *   부산·대구·인천·울산과 경기 대부분(91,394건)이 파일은 남은 채 서비스에서 사라진 적이 있다.
 * @param {boolean} [opts.salvage] 남아 있는 샤드만으로 index를 다시 세운다. 빠진 샤드를
 *   용납하고 축소도 허용하므로 복구할 때만 쓴다.
 * @returns {Promise<{shards: number, total: number, reclaimed: string[], missing: string[]}>}
 */
export async function mergeAndSave(store, payload, { allCodes = [], salvage = false, log = () => {} } = {}) {
  const prev = await readShard('index.json', { requireExists: true })
  const registered = new Set(Object.keys(prev?.sgg || {}))
  const incoming = groupBySgg(payload.items)
  const codes = new Set([...registered, ...allCodes.map(({ code }) => code), ...incoming.keys()])

  const builder = createShardBuilder()
  const touchedSidos = new Set()
  const reclaimed = []
  const missing = []
  let before = 0
  let written = 0
  await mapLimit([...codes], REGION_CONCURRENCY, async (code) => {
    const stored = await readShard(`sgg/${code}.json`, { requireExists: true })
    if (!stored?.items && registered.has(code) && !salvage) throw new Error(`시군구 샤드 누락: sgg/${code}.json`)
    const old = stored?.items || []
    const fresh = incoming.get(code) || []
    if (old.length === 0) missing.push(code)
    if (old.length + fresh.length === 0) return
    before += old.length

    const shard = builder.addRegion(code, fresh.length > 0 ? mergeItems(old, fresh) : old)
    const isReclaimed = old.length > 0 && !registered.has(code)
    if (isReclaimed) reclaimed.push(code)
    if (fresh.length > 0 || isReclaimed || salvage) touchedSidos.add(shard.value.items[0].sido)
    if (fresh.length > 0) {
      await store.setJSON(shard.key, shard.value)
      written++
    }
  })

  // 이번 저장이 기존보다 데이터를 줄이면 막는다. 유실은 조용히 일어나고
  // (샤드 파일은 남고 index만 작아진다) 스스로 복구되지 않는다.
  const prevTotal = prev?.total_items || 0
  if (builder.total === 0) throw new Error('저장할 거래가 없습니다.')
  if (prevTotal > builder.total && !salvage) {
    throw new Error(
      `저장 거부: 기존 ${prevTotal.toLocaleString()}건 → 이번 ${builder.total.toLocaleString()}건으로 줄어듭니다.`
    )
  }
  if (reclaimed.length > 0) log(`index에 없던 시군구 ${reclaimed.length}개를 되찾았습니다`)
  log(`기존 ${before}건과 병합 → ${builder.total}건 (신규 ${builder.total - before}건)`)

  const shards = builder.finish(payload)
  const indexShard = shards.pop()
  // 전체는 150MB라 매번 다 쓰는 것은 낭비다. 바뀐 시도와 전국 샤드만 쓴다.
  const targets = shards.filter((s) => isTouched(s.key, touchedSidos))
  await mapLimit(targets, REGION_CONCURRENCY, ({ key, value }) => store.setJSON(key, value))
  await store.setJSON(indexShard.key, indexShard.value)
  return { shards: written + targets.length + 1, total: builder.total, reclaimed, missing }
}

/** 이번에 바뀐 시도의 샤드인가. 시도에 묶이지 않은 전국 샤드는 항상 참이다. */
function isTouched(key, sidos) {
  const [, dir, name] = key.match(/^(sido|type)\/(.+)\.json$/) || []
  if (dir === 'sido') return sidos.has(name)
  if (dir === 'type' && name.includes('-')) return sidos.has(name.slice(name.indexOf('-') + 1))
  return true
}

/**
 * index.json이 아니라 "있을 수 있는 모든 시군구 코드"를 직접 순회해 데이터를
 * 되짚는다. index.json이 불완전한 상태로 저장된 적이 있다면(과거 버그 등)
 * readAllItems()는 그 불완전한 목록만 복원하지만, 이 함수는 개별 시군구
 * 샤드 파일이 남아있는 한 index 목록과 무관하게 전부 찾아낸다.
 * @param {{code:string}[]} allCodes 점검할 전체 시군구 코드 목록
 */
export async function reconcileFromShards(allCodes) {
  const all = []
  const found = []
  const missing = []
  const shards = await mapLimit(allCodes, BLOB_CONCURRENCY, ({ code }) =>
    readShard(`sgg/${code}.json`, { requireExists: true })
  )
  for (const [i, { code }] of allCodes.entries()) {
    const shard = shards[i]
    if (shard?.items?.length) {
      for (const it of shard.items) all.push(it)
      found.push(code)
    } else {
      missing.push(code)
    }
  }
  return { items: all, found, missing }
}

/** 메타데이터 + 사전 계산 통계. 오래됐거나 없으면 null. */
export async function readIndex() {
  const idx = await readShard('index.json')
  if (!idx || !idx.last_update) return null
  if (Date.now() - new Date(idx.last_update).getTime() > STALE_MS) return null
  return idx
}
