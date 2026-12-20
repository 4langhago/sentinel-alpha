// 수집이 조용히 멈추거나 조용히 빠뜨리는 것을 막는 회귀 테스트.
//
// 운영에서 실제로 벌어진 일(2026-12-19 확인):
//   - 실거래 자동 수집은 배포 후 한 번도 저장에 성공하지 못해 화면이 샘플로 바뀌었다.
//   - 공매는 멈춘 지 14일이 지나자 매번 1페이지부터 다시 시작해 스스로 못 살아났다.
//   - 거래가 한 달 1,000건을 넘는 지역은 넘친 만큼 빠져 있었다.
// 저장소(Netlify Blobs)와 공공 API만 가짜로 바꾸고 나머지는 실제 코드를 돌린다.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const blobs = vi.hoisted(() => ({
  stores: new Map<string, Map<string, string>>(),
  writes: [] as string[],
  failReads: new Set<string>(),
  failWrites: false,
  /** 이만큼 쓴 뒤부터 실패한다 (저장 도중 강제 종료 흉내) */
  writesLeft: Infinity,
}))

vi.mock('@netlify/blobs', () => ({
  getStore: (name: string) => {
    // 라이브러리가 스토어 객체를 캐시하므로, 내용은 부를 때마다 새로 찾는다.
    const data = () => {
      if (!blobs.stores.has(name)) blobs.stores.set(name, new Map())
      return blobs.stores.get(name)!
    }
    return {
      get: async (key: string) => {
        if (blobs.failReads.has(key)) throw new Error('일시적 읽기 실패')
        return JSON.parse(data().get(key) ?? 'null')
      },
      setJSON: async (key: string, value: unknown) => {
        if (blobs.failWrites || blobs.writesLeft-- <= 0) throw new Error('쓰기 실패')
        blobs.writes.push(`${name}:${key}`)
        data().set(key, JSON.stringify(value))
      },
    }
  },
}))
// 저장소에 없는 샤드는 로컬 수집 파일로 폴백한다. 개발 PC의 실제 데이터가 섞이지 않게
// 파일을 읽기 직전의 키 검사에서 모두 막는다.
vi.mock('../../../netlify/functions/lib/shardKey.mjs', () => ({ isSafeShardKey: () => false }))

import { buildPlan, collectTrades, monthsToCover } from '../../../netlify/functions/lib/collect.mjs'
import { buildShards, progressFrom } from '../../../netlify/functions/lib/storage.mjs'
import { buildAuctionShards } from '../../../netlify/functions/lib/auctionStorage.mjs'
import { runTradeRefresh } from '../../../netlify/functions/lib/refreshTrades.mjs'
import { runAuctionRefresh, pickDivision } from '../../../netlify/functions/lib/refreshAuctions.mjs'
import { recordRun } from '../../../netlify/functions/lib/runState.mjs'
import { ALL_SGG, findSggByCode } from '../../../netlify/functions/lib/regionCodes.mjs'
import { findProblems } from '../../../scripts/check-freshness.mjs'

const DAY = 86_400_000
const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString()
const read = (store: string, key: string) => JSON.parse(blobs.stores.get(store)?.get(key) || 'null')
const seed = (store: string, shards: { key: string; value: unknown }[]) =>
  blobs.stores.set(store, new Map(shards.map((s) => [s.key, JSON.stringify(s.value)])))

const xml = (items: string[], total: number) =>
  `<response><header><resultCode>00</resultCode></header><body>${items.join('')}<totalCount>${total}</totalCount></body></response>`
const apiError = (msg: string, code: string) =>
  `<r><returnAuthMsg>${msg}</returnAuthMsg><returnReasonCode>${code}</returnReasonCode></r>`

/** 요청 하나를 받아 XML을 돌려주는 가짜 공공 API로 바꾼다. 요청 기록을 돌려준다. */
function fakeApi(respond: (q: URLSearchParams, path: string, n: number) => string | Response) {
  const requests: URLSearchParams[] = []
  vi.stubGlobal('fetch', async (input: string) => {
    const url = new URL(input)
    requests.push(url.searchParams)
    const r = respond(url.searchParams, url.pathname, requests.length)
    return r instanceof Response ? r : new Response(r)
  })
  return requests
}

const dealXml = (q: URLSearchParams, i: number) => {
  const ym = q.get('DEAL_YMD')!
  return `<item><aptNm>단지${i}</aptNm><umdNm>동</umdNm><sggCd>${q.get('LAWD_CD')}</sggCd><excluUseAr>84</excluUseAr><dealYear>${ym.slice(0, 4)}</dealYear><dealMonth>${ym.slice(4)}</dealMonth><dealDay>1</dealDay><dealAmount>50,000</dealAmount><floor>3</floor></item>`
}
const oneDeal = (q: URLSearchParams) => xml([dealXml(q, 1)], 1)

const trade = (code: string, id: string, date = '2026-08-15') => {
  const s = ALL_SGG.find((x: { code: string }) => x.code === code)
  return {
    id, name: '기존단지', sgg_code: code, sido: s.sido, sgg: s.sgg, region_name: s.name,
    property_type: 'APARTMENT', deal_type: 'TRADE', area: 84, deal_date: date, price: 1, price_per_pyeong: 1,
  }
}

beforeEach(() => {
  blobs.stores.clear()
  blobs.writes.length = 0
  blobs.failReads.clear()
  blobs.failWrites = false
  blobs.writesLeft = Infinity
})
afterEach(() => vi.unstubAllGlobals())

describe('실거래 수집', () => {
  it('한 달 거래가 1,000건을 넘으면 다음 페이지까지 받는다', async () => {
    fakeApi((q) => {
      const page = Number(q.get('pageNo'))
      const count = page === 1 ? 1000 : 300
      return xml(Array.from({ length: count }, (_, i) => dealXml(q, page * 10_000 + i)), 1300)
    })
    const { payload } = await collectTrades({ serviceKey: 'k', months: 1, sidoFilter: ['세종'], serviceIds: ['APT_TRADE'] })
    expect(payload.items).toHaveLength(1300)
    expect(payload.stats.calls).toBe(2)
  })

  it('오래 멈췄다 살아나면 빠진 달까지 거슬러 받는다', () => {
    const now = new Date(2026, 11, 19)
    expect(monthsToCover('2026-08-31T10:00:00Z', 3, now)).toBe(6) // 신고가 덜 들어온 7월부터 12월까지
    expect(monthsToCover('2026-12-18T00:30:00Z', 3, now)).toBe(3)
    expect(monthsToCover(undefined, 3, now)).toBe(3)
  })

  it('한 번도 안 받은 지역, 그다음 가장 오래된 지역부터 돈다', () => {
    const at = (d: number) => ({ done: ago(d), tried: ago(d) })
    const progress = Object.fromEntries(ALL_SGG.map((s: { code: string }) => [s.code, at(1)]))
    delete progress['50110']
    progress['26110'] = at(9)
    const order = [...new Set(buildPlan({ progress }).map((p: any) => p.sgg.code))]
    expect(order.slice(0, 2)).toEqual(['50110', '26110'])
  })

  it('하루 한도씩 며칠 돌면 모든 시군구가 빠짐없이 갱신된다', async () => {
    const requests = fakeApi(oneDeal)
    seed('trades', buildShards({ items: [trade('11110', 'old')], last_update: ago(110), source: 'molit' }))
    let days = 0
    const done = () => Object.values(progressFrom(read('trades', 'index.json'))).filter((p: any) => p.done > ago(1)).length
    while (days < 10 && done() < ALL_SGG.length) {
      const before = requests.length
      const r = await runTradeRefresh({ serviceKey: 'k' })
      expect(r.ok).toBe(true)
      expect(requests.length - before).toBeLessThanOrEqual(900)
      days++
    }
    expect(days).toBe(Math.ceil((ALL_SGG.length * 15) / 900)) // 낭비 없이 이어 돈다
    expect(read('trades', 'sgg/11110.json').items.some((it: any) => it.id === 'old')).toBe(true)
  })

  it('도중에 일일 한도에 걸려도 그때까지 받은 것은 저장하고, 다 받은 지역만 완료로 남긴다', async () => {
    seed('trades', buildShards({ items: [trade('11110', 'old')], last_update: ago(2), source: 'molit' }))
    fakeApi((q, _path, n) => (n > 40 ? apiError('LIMITED_NUMBER_OF_SERVICE_REQUESTS_EXCEEDS_ERROR', '22') : oneDeal(q)))
    const r = await runTradeRefresh({ serviceKey: 'k' })
    expect(r).toMatchObject({ ok: true, stopped: 'quota' })
    const index = read('trades', 'index.json')
    // 40회 = 지역당 15회(3개월 × 5종목) × 2곳 + 세 번째 지역의 2개월치.
    // 가짜 거래는 종목이 달라도 id가 같아 지역·월마다 1건이 된다 → 3 + 3 + 2 + 기존 1
    expect(index.total_items).toBe(9)
    // 완료로 남는 것은 다 받은 두 곳 + 기존 기록 한 곳
    expect(Object.values(index.sgg_progress).filter((p: any) => p.done)).toHaveLength(3)
  })

  it('키가 거부되면 기존 데이터를 건드리지 않는다', async () => {
    seed('trades', buildShards({ items: [trade('11110', 'old')], last_update: ago(2), source: 'molit' }))
    fakeApi(() => apiError('SERVICE_KEY_IS_NOT_REGISTERED_ERROR', '30'))
    const r = await runTradeRefresh({ serviceKey: 'k' })
    expect(r.ok).toBe(false)
    expect(r.fatal).toBeTruthy()
    expect(blobs.writes).toEqual([])
  })

  it('바뀐 지역의 샤드만 다시 쓴다', async () => {
    seed('trades', buildShards({ items: [trade('11110', 'a'), trade('26110', 'b')], last_update: ago(2), source: 'molit' }))
    fakeApi(oneDeal)
    await runTradeRefresh({ serviceKey: 'k', sidoFilter: ['세종'] })
    expect(blobs.writes).toContain('trades:sido/세종.json')
    expect(blobs.writes).not.toContain('trades:sgg/11110.json')
    expect(blobs.writes).not.toContain('trades:sido/부산.json')
    expect(blobs.writes[blobs.writes.length - 1]).toBe('trades:index.json')
    expect(Object.keys(read('trades', 'index.json').sgg)).toEqual(expect.arrayContaining(['11110', '26110']))
  })

  it('지역별 기록이 없는 예전 인덱스는 마지막 갱신 시각을 이어받는다', () => {
    expect(progressFrom({ last_update: 'T', sgg: { '11110': {} } })).toEqual({ '11110': { done: 'T', tried: 'T' } })
    expect(progressFrom(null)).toEqual({})
  })

  it('한 종목의 API가 계속 고장 나도 나머지 지역이 차례로 돌고, 완료로 속이지 않는다', async () => {
    seed('trades', buildShards({ items: [trade('11110', 'old')], last_update: ago(2), source: 'molit' }))
    fakeApi((q, path) => (path.includes('AptRent') ? new Response('<html>점검</html>', { status: 500 }) : oneDeal(q)))
    for (let day = 0; day < 4; day++) expect((await runTradeRefresh({ serviceKey: 'k' })).completed_sgg).toBe(0)
    const { sgg_progress } = read('trades', 'index.json')
    expect(Object.keys(sgg_progress)).toHaveLength(ALL_SGG.length)
    expect(Object.values(sgg_progress).filter((p: any) => p.done > ago(1))).toEqual([])
  })

  it('원래 되던 종목이 장애로 거부되면 그 지역을 완료로 치지 않는다', async () => {
    seed('trades', buildShards({ items: [trade('11110', 'old')], last_update: ago(2), source: 'molit' }))
    fakeApi((q, path) => (path.includes('AptRent') ? apiError('SERVICE_KEY_IS_NOT_REGISTERED_ERROR', '30') : oneDeal(q)))
    const r = await runTradeRefresh({ serviceKey: 'k', sidoFilter: ['울산'] })
    expect(r).toMatchObject({ ok: true, completed_sgg: 0, skipped_services: ['APT_RENT'] })
  })

  it('200으로 온 점검 화면이나 거래가 한 건도 없는 지역은 완료가 아니다', async () => {
    fakeApi(() => '<html>서비스 점검 중</html>')
    const broken = await collectTrades({ serviceKey: 'k', sidoFilter: ['세종'] })
    expect(broken.completedSgg).toEqual([])
    expect(broken.payload.stats.errors).toBe(15)
    fakeApi(() => xml([], 0))
    const empty = await collectTrades({ serviceKey: 'k', sidoFilter: ['세종'] })
    expect(empty.completedSgg).toEqual([])
    expect(empty.errors.join()).toContain('지역코드')
  })

  it('빈 달을 채우기에 모자란 기간만 받으면 완료로 치지 않는다', async () => {
    fakeApi(oneDeal)
    const progress = { '36110': { done: ago(110), tried: ago(110) } }
    const run = (months?: number) => collectTrades({ serviceKey: 'k', sidoFilter: ['세종'], progress, months })
    expect((await run(3)).completedSgg).toEqual([])
    expect((await run()).completedSgg).toEqual(['36110'])
  })

  it('인덱스를 못 읽으면 이번 수집분만으로 덮어쓰지 않는다', async () => {
    seed('trades', buildShards({ items: [trade('11110', 'old')], last_update: ago(2), source: 'molit' }))
    fakeApi(oneDeal)
    blobs.failReads.add('index.json')
    await expect(runTradeRefresh({ serviceKey: 'k', sidoFilter: ['세종'] })).rejects.toThrow('읽기 실패')
    expect(blobs.writes).toEqual([])
  })

  it('시군구 샤드를 하나라도 못 읽으면 인덱스를 쓰지 않아 서비스가 그대로 남는다', async () => {
    const items = [trade('11110', 'a'), trade('26110', 'b')]
    seed('trades', buildShards({ items, last_update: ago(2), source: 'molit' }))
    const before = read('trades', 'index.json')
    fakeApi(oneDeal)
    blobs.failReads.add('sgg/26110.json')
    expect(await runTradeRefresh({ serviceKey: 'k', sidoFilter: ['세종'] })).toMatchObject({ ok: false, reason: 'save_failed' })
    expect(read('trades', 'index.json')).toEqual(before)
  })

  it('인덱스에서 빠진 지역의 샤드가 남아 있으면 되찾는다', async () => {
    const items = [trade('11110', 'a'), trade('26110', 'b')]
    seed('trades', buildShards({ items, last_update: ago(2), source: 'molit' }))
    const broken = read('trades', 'index.json')
    delete broken.sgg['26110']
    blobs.stores.get('trades')?.set('index.json', JSON.stringify({ ...broken, total_items: 1 }))
    fakeApi(oneDeal)
    await runTradeRefresh({ serviceKey: 'k', sidoFilter: ['세종'] })
    expect(read('trades', 'index.json').sgg['26110'].total).toBe(1)
    expect(read('trades', 'sido/부산.json').items).toHaveLength(1)
  })

  it('저장에 실패해도 쓴 호출 수는 돌려준다', async () => {
    seed('trades', buildShards({ items: [trade('11110', 'old')], last_update: ago(2), source: 'molit' }))
    fakeApi(oneDeal)
    blobs.failWrites = true
    expect(await runTradeRefresh({ serviceKey: 'k', sidoFilter: ['세종'] })).toMatchObject({ ok: false, reason: 'save_failed', calls: 15 })
  })

  it('지역코드가 실제 도시와 맞고, 저장된 거래의 이름도 코드표를 따른다', () => {
    const name = (code: string) => findSggByCode(code)?.name
    expect([name('47130'), name('47170'), name('47190'), name('48310')]).toEqual(['경북 경주시', '경북 안동시', '경북 구미시', '경남 거제시'])
    for (const retired of ['41190', '41590', '29110', '46110', '47110']) expect(name(retired)).toBeUndefined()
    expect(new Set(ALL_SGG.map((s: { code: string }) => s.code)).size).toBe(ALL_SGG.length)
    const wrong = { ...trade('47130', 'x'), sgg: '포항시 북구', region_name: '경북 포항시 북구' }
    const shards = buildShards({ items: [wrong], last_update: 'T', source: 'molit' })
    expect(shards.find((s: any) => s.key === 'sgg/47130.json').value.items[0].region_name).toBe('경북 경주시')
  })
})

describe('공매 수집', () => {
  const DIVISIONS = ['0007', '0005', '0010', '0002']
  const marks = (days: number) => Object.fromEntries(DIVISIONS.map((d) => [d, ago(days)]))
  const auction = (id: string) => ({
    id, sgg_code: '11110', sido: '서울', sgg: '종로구', region_name: '서울 종로구',
    prpt_div: '압류재산', status: 'OPEN', bid_end_at: new Date(Date.now() + 30 * DAY).toISOString(),
  })
  const seedAuctions = (division_watermarks: object, extra = {}) =>
    seed('auctions', buildAuctionShards({
      items: [auction('old-1')], last_update: ago(57), source: 'onbid', division_watermarks, ...extra,
    }))
  const index = () => read('auctions', 'auction/index.json')

  /** 한 재산유형에 pages × 500건이 있는 온비드 흉내 */
  const onbid = (pages: number, broken?: number) =>
    fakeApi((q) => {
      const page = Number(q.get('pageNo'))
      if (page === broken) return '<r><returnAuthMsg>HTTP ROUTING ERROR</returnAuthMsg><returnReasonCode>04</returnReasonCode></r>'
      const items = page > pages ? [] : Array.from({ length: 500 }, (_, i) =>
        `<item><cltrMngNo>${q.get('prptDivCd')}-${page}-${i}</cltrMngNo><pbctCdtnNo>1</pbctCdtnNo><ltnoPnu>1111010100100010000</ltnoPnu><lctnSdnm>서울특별시</lctnSdnm><lctnSggnm>종로구</lctnSggnm><cltrBidEndDt>209912311600</cltrBidEndDt></item>`)
      return xml(items, pages * 500)
    })

  it('14일 넘게 멈췄어도 전량을 여러 번에 나눠 이어받아 끝낸다', async () => {
    seedAuctions(marks(57))
    const requests = onbid(6)
    const firstRun = Date.now()
    let last: any
    let runs = 0
    do {
      last = await runAuctionRefresh({ serviceKey: 'k', maxCalls: 4, divisionOverride: '0007' })
    } while (last.incomplete && ++runs < 8)
    expect(last).toMatchObject({ ok: true, incremental: false, incomplete: false })
    expect(new Set(requests.map((q) => q.get('pageNo')))).toEqual(new Set(['1', '2', '3', '4', '5', '6']))
    expect(index().total_items).toBe(3001)
    expect(index().division_cursors).toEqual({})
    // 끝난 시각이 아니라 훑기 시작한 시각이어야, 그사이 바뀐 물건을 다음 증분이 다시 본다.
    expect(Math.abs(Date.parse(index().division_watermarks['0007']) - firstRun)).toBeLessThan(500)
    // 다음 실행은 다시 증분으로 돌아온다.
    onbid(0)
    expect(await runAuctionRefresh({ serviceKey: 'k', divisionOverride: '0007' })).toMatchObject({ ok: true, incremental: true })
  })

  it('페이지를 못 받고 끝난 실행은 워터마크를 전진시키지 않고 그 페이지부터 잇는다', async () => {
    const before = marks(2)
    seedAuctions(before)
    onbid(3, 2)
    await runAuctionRefresh({ serviceKey: 'k', divisionOverride: '0005' })
    expect(index().division_watermarks['0005']).toBe(before['0005'])
    expect(index().division_cursors['0005']).toMatchObject({ page: 2, mode: 'incremental' })
  })

  it('바뀐 물건이 없어도 확인한 시각은 전진시킨다', async () => {
    const before = marks(10)
    seedAuctions(before)
    onbid(0)
    const r = await runAuctionRefresh({ serviceKey: 'k', divisionOverride: '0010' })
    expect(r).toMatchObject({ ok: true, collected: 0 })
    expect(Date.parse(index().division_watermarks['0010'])).toBeGreaterThan(Date.now() - DAY)
    expect(index().division_watermarks['0007']).toBe(before['0007'])
    expect(index().total_items).toBe(1)
  })

  it('인덱스를 못 읽으면 다른 재산유형의 기록을 지우지 않고 실행을 접는다', async () => {
    seedAuctions(marks(2))
    onbid(1)
    blobs.failReads.add('auction/index.json')
    await expect(runAuctionRefresh({ serviceKey: 'k' })).rejects.toThrow('읽기 실패')
    expect(blobs.writes).toEqual([])
  })

  it('바뀐 물건이 없다는 응답은 어떤 모양이든 정상으로 받는다', async () => {
    const nothing = [
      xml([], 0),
      '<response><header><resultCode>00</resultCode></header><body><items/></body></response>',
      apiError('NODATA_ERROR', '03'),
    ]
    for (const body of nothing) {
      const before = marks(2)
      seedAuctions(before)
      fakeApi(() => body)
      expect(await runAuctionRefresh({ serviceKey: 'k', divisionOverride: '0010' })).toMatchObject({ ok: true, collected: 0 })
      expect(index().division_watermarks['0010'] > before['0010']).toBe(true)
    }
  })

  it('서버 오류나 빈 페이지를 "끝"으로 보지 않는다', async () => {
    const before = marks(2)
    for (const bad of [new Response('', { status: 503 }), new Response('<html>점검</html>'), new Response(xml([], 1500))]) {
      seedAuctions(before)
      fakeApi(() => bad.clone())
      const r = await runAuctionRefresh({ serviceKey: 'k', divisionOverride: '0010' })
      expect(r.ok).toBe(false)
      expect(index().division_watermarks['0010']).toBe(before['0010'])
    }
  })

  it('이어받는 사이 목록이 줄었으면 줄어든 만큼 되돌아가 끝낸다', async () => {
    const cursor = { page: 6, mode: 'full', startedAt: ago(0.5), total: 4000 }
    seedAuctions(marks(57), { division_cursors: { '0007': cursor } })
    const requests = onbid(4)
    const r = await runAuctionRefresh({ serviceKey: 'k', divisionOverride: '0007' })
    expect(r).toMatchObject({ ok: true, incomplete: false })
    expect(requests.map((q) => q.get('pageNo'))).toEqual(['6', '2', '3', '4'])
    expect(index().division_watermarks['0007']).toBe(cursor.startedAt)
    expect(index().division_cursors).toEqual({})
  })

  it('저장에 실패해도 쓴 호출 수는 돌려준다', async () => {
    seedAuctions(marks(2))
    onbid(2)
    blobs.failWrites = true
    expect(await runAuctionRefresh({ serviceKey: 'k' })).toMatchObject({ ok: false, reason: 'save_failed', calls: 2 })
  })

  it('지역이 바로잡힌 물건은 옛 지역에서 빠지고 처음 본 시각을 지킨다', async () => {
    const moved = { ...auction('0007-1-0-1'), sgg_code: '', sgg: '', first_seen_at: '2026-01-01T00:00:00.000Z' }
    seed('auctions', buildAuctionShards({
      items: [moved, auction('old-1')], last_update: ago(2), source: 'onbid', division_watermarks: marks(2),
    }))
    onbid(1)
    await runAuctionRefresh({ serviceKey: 'k', divisionOverride: '0007' })
    expect(read('auctions', 'auction/orphan.json').items).toEqual([])
    const stored = read('auctions', 'auction/sgg/11110.json').items.filter((it: any) => it.id === moved.id)
    expect(stored).toMatchObject([{ sgg_code: '11110', first_seen_at: moved.first_seen_at }])
    expect(index().total_items).toBe(501)
  })

  it('저장이 어느 순간에 끊겨도 물건을 잃지 않고, 남은 중복은 다음 실행이 걷어 낸다', async () => {
    // 물건마다 [옛 지역, 새 지역]. 11680은 인덱스에 없던 지역, ''는 코드가 없는 물건이다.
    const moves = { a: ['', '11110'], b: ['11140', '11110'], c: ['11110', ''], d: ['11140', '11680'], e: ['', '11680'] }
    const at = (id: string, sgg_code: string) => ({ ...auction(id), sgg_code })
    const items = [
      ...Object.entries(moves).map(([id, [from]]) => at(`${id}-1`, from)),
      at('keep-1', ''), at('keep-2', '11140'), at('keep-3', '11110'),
    ]
    const item = (id: string, to: string) =>
      `<item><cltrMngNo>${id}</cltrMngNo><pbctCdtnNo>1</pbctCdtnNo><ltnoPnu>${to && `${to}10100100010000`}</ltnoPnu><lctnSdnm>서울특별시</lctnSdnm><lctnSggnm>구</lctnSggnm><cltrBidEndDt>209912311600</cltrBidEndDt></item>`
    const api = () => fakeApi(() => xml(Object.entries(moves).map(([id, [, to]]) => item(id, to)), 5))
    /** 인덱스를 따라가면 닿는 물건들 */
    const ids = () => ['orphan', ...Object.keys(index().sgg).map((code) => `sgg/${code}`)]
      .flatMap((k) => read('auctions', `auction/${k}.json`)?.items.map((it: any) => it.id) || []) as string[]
    for (let writes = 0; ; writes++) {
      seed('auctions', buildAuctionShards({ items, last_update: ago(2), source: 'onbid', division_watermarks: marks(2) }))
      api()
      blobs.writesLeft = writes
      const first = await runAuctionRefresh({ serviceKey: 'k', divisionOverride: '0007' })
      for (const it of items) expect(ids()).toContain(it.id)

      // 다른 재산유형의 실행이 먼저 와도 저장이 막히거나 중복이 집계되지 않는다
      blobs.writesLeft = Infinity
      fakeApi(() => xml([item('other', '11140')], 1))
      expect((await runAuctionRefresh({ serviceKey: 'k', divisionOverride: '0010' })).ok).toBe(true)
      for (const it of items) expect(ids()).toContain(it.id)
      api()
      expect((await runAuctionRefresh({ serviceKey: 'k', divisionOverride: '0007' })).ok).toBe(true)
      expect(new Set(ids()).size).toBe(ids().length)
      expect(index().total_items).toBe(items.length + 1)
      if (first.ok) break
    }
  })

  it('시군구 코드가 없는 물건의 샤드가 사라졌으면 저장하지 않는다', async () => {
    seedAuctions(marks(2))
    blobs.stores.get('auctions')?.delete('auction/orphan.json')
    onbid(1)
    expect(await runAuctionRefresh({ serviceKey: 'k', divisionOverride: '0007' })).toMatchObject({ ok: false, reason: 'save_failed' })
  })

  it('되돌아가는 중에 호출을 다 쓰거나 0건 응답을 받으면 완주로 치지 않는다', async () => {
    const cursor = { page: 6, mode: 'full', startedAt: ago(0.5), total: 4000 }
    const before = marks(57)
    for (const [pages, maxCalls] of [[4, 1], [0, 50]]) {
      seedAuctions(before, { division_cursors: { '0007': cursor } })
      onbid(pages)
      await runAuctionRefresh({ serviceKey: 'k', divisionOverride: '0007', maxCalls })
      expect(index().division_watermarks['0007']).toBe(before['0007'])
      expect(index().division_cursors['0007']).toMatchObject({ mode: 'full', startedAt: cursor.startedAt })
    }
  })

  it('빈 저장소에서 첫 실행이 끊겨도 나머지 재산유형을 "다 봤다"고 치지 않는다', async () => {
    onbid(6)
    expect(await runAuctionRefresh({ serviceKey: 'k', maxCalls: 2 })).toMatchObject({ ok: true, incomplete: true })
    expect(await runAuctionRefresh({ serviceKey: 'k', maxCalls: 2, divisionOverride: '0002' })).toMatchObject({ incremental: false })
  })

  it('한 종류가 계속 실패해도 나머지 차례가 온다', () => {
    const stuck = { ...marks(1), '0005': ago(60) }
    const attempts: Record<string, string> = {}
    const picked = DIVISIONS.map((_, i) => {
      const d = pickDivision(stuck, attempts)
      attempts[d] = new Date(Date.now() + i * 1000).toISOString()
      return d
    })
    expect(picked[0]).toBe('0005')
    expect(new Set(picked).size).toBe(4)
  })
})

describe('실행 기록과 중단 알림', () => {
  it('예외를 삼키고 실패로 남긴다 — 던지면 Netlify가 재실행해 호출 한도를 쓴다', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const boom = async () => { throw new Error('저장 실패') }
    await recordRun('trades', boom)
    const r = await recordRun('trades', boom)
    expect(r).toMatchObject({ ok: false, reason: 'exception' })
    expect(read('ops', 'trades.json')).toMatchObject({ consecutive_failures: 2, running_since: null })

    await recordRun('trades', async () => ({ ok: true }))
    expect(read('ops', 'trades.json')).toMatchObject({ consecutive_failures: 0 })
    expect(read('ops', 'trades.json').last_success_at).toBeTruthy()
  })

  it('이미 도는 중이면 건너뛰고, 죽은 실행의 표시는 무시한다', async () => {
    const run = vi.fn(async () => ({ ok: true }))
    seed('ops', [{ key: 'auctions.json', value: { running_since: new Date(Date.now() - 60_000).toISOString() } }])
    expect(await recordRun('auctions', run)).toMatchObject({ skipped: true })
    seed('ops', [{ key: 'auctions.json', value: { running_since: new Date(Date.now() - 20 * 60_000).toISOString() } }])
    expect(await recordRun('auctions', run)).toMatchObject({ ok: true })
    expect(run).toHaveBeenCalledTimes(1)
  })

  it('하루 호출 한도는 실행을 나눠도 합쳐서 센다', async () => {
    const left: number[] = []
    const use = (calls: number) => async ({ callsLeft }: { callsLeft: number }) => (left.push(callsLeft), { ok: true, calls })
    await recordRun('trades', use(700))
    await recordRun('trades', use(200))
    expect(await recordRun('trades', use(1))).toMatchObject({ ok: false, skipped: true })
    expect(left).toEqual([900, 200])
  })

  it('도중에 강제 종료된 실행은 쓸 수 있던 최대치를 쓴 것으로 센다', async () => {
    let whileRunning: any
    await recordRun('auctions', async () => ((whileRunning = read('ops', 'auctions.json')), { ok: true, calls: 3 }), 120)
    expect(whileRunning.calls.count).toBe(120)
    expect(read('ops', 'auctions.json').calls.count).toBe(3)
  })

  it('수집이 멈추거나 한 재산유형만 밀려도 찾아낸다', () => {
    const health = (tradeDays: number, divisionDays: number, is_live = true, overdue = 0) => ({
      is_live,
      collection: {
        trades: { last_success_at: ago(tradeDays), overdue_regions: overdue },
        auctions: { last_success_at: ago(0.1), division_watermarks: { '0007': ago(0.5), '0005': ago(divisionDays) } },
      },
    })
    expect(findProblems(health(1, 1))).toEqual([])
    expect(findProblems(health(3, 1)).join()).toContain('실거래 수집이 멈췄습니다')
    expect(findProblems(health(1, 5)).join()).toContain('0005')
    expect(findProblems(health(1, 1, false)).join()).toContain('샘플')
    expect(findProblems(health(1, 1, true, 7)).join()).toContain('7곳')
    expect(findProblems({ is_live: false })).toHaveLength(3)
  })
})
