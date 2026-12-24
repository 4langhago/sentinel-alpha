// 공매 마감 판정의 시간대 회귀 테스트.
//
// 운영에서 실제로 벌어진 일: bid_end_at은 온비드 값 그대로 한국 시각(+09:00)이고 현재 시각은
// toISOString()의 UTC(Z)인데, 둘을 문자열로 비교했다. 오프셋이 무시돼 마감 판정이 9시간
// 늦었다 — 오전 10시에 끝난 물건이 저녁 7시까지 "입찰 가능"·마감임박 목록에 남았다.
import { describe, it, expect, afterEach, vi } from 'vitest'
import {
  bidEndMs,
  effectiveStatus,
  mergeAuctions,
  buildAuctionShards,
} from '../../../netlify/functions/lib/auctionStorage.mjs'

/** 2026-12-24 14:00 KST */
const NOW = '2026-12-24T05:00:00.000Z'

const auction = (id: string, bid_end_at: string, extra = {}) => ({
  id, sgg_code: '11110', sido: '서울', sgg: '종로구', region_name: '서울 종로구',
  prpt_div: '압류재산', status: 'OPEN', bid_end_at,
  first_seen_at: '2026-12-23T00:00:00.000Z', last_seen_at: '2026-12-24T00:00:00.000Z',
  ...extra,
})
/** 오늘 오전 10시(KST)에 끝난 물건 — 4시간 전에 끝났다 */
const endedThisMorning = () => auction('ended', '2026-12-24T10:00:00+09:00')
/** 오늘 저녁 6시(KST)에 끝나는 물건 — 4시간 남았다 */
const endsTonight = () => auction('tonight', '2026-12-24T18:00:00+09:00')

afterEach(() => {
  vi.useRealTimers()
})

describe('bidEndMs', () => {
  it('한국 시각 오프셋을 반영한 시각을 돌려준다', () => {
    expect(bidEndMs(endedThisMorning())).toBe(Date.parse('2026-12-24T01:00:00.000Z'))
  })

  it('비어 있거나 읽을 수 없는 종료일시는 모르는 값(null)이다', () => {
    expect(bidEndMs(auction('x', ''))).toBeNull()
    expect(bidEndMs(auction('x', '미정'))).toBeNull()
    expect(bidEndMs(null)).toBeNull()
  })
})

describe('effectiveStatus', () => {
  it('한국 시각으로 이미 끝난 물건은 UTC 문자열이 더 작아 보여도 마감이다', () => {
    // 문자열로는 '2026-12-24T10…' > '2026-12-24T05…' 라 예전에는 OPEN이었다.
    expect(effectiveStatus(endedThisMorning(), NOW)).toBe('CLOSED')
  })

  it('아직 끝나지 않은 물건은 그대로 둔다', () => {
    expect(effectiveStatus(endsTonight(), NOW)).toBe('OPEN')
  })

  it('종료 시각 정각부터 마감이고, 1분 전까지는 진행 중이다', () => {
    expect(effectiveStatus(endedThisMorning(), '2026-12-24T01:00:00.000Z')).toBe('CLOSED')
    expect(effectiveStatus(endedThisMorning(), '2026-12-24T00:59:00.000Z')).toBe('OPEN')
  })

  it('종료일시를 모르면 저장된 상태를 따른다', () => {
    expect(effectiveStatus(auction('x', '미정'), NOW)).toBe('OPEN')
    expect(effectiveStatus(auction('x', ''), NOW)).toBe('OPEN')
  })
})

describe('mergeAuctions — 이번 수집에서 안 보인 물건', () => {
  it('한국 시각으로 이미 끝났으면 마감 처리하고, 남은 물건은 건드리지 않는다', () => {
    const { items, closed } = mergeAuctions([endedThisMorning(), endsTonight()], [], new Set(), NOW)
    const byId = Object.fromEntries(items.map((it: { id: string }) => [it.id, it]))
    expect(closed).toBe(1)
    expect(byId.ended.status).toBe('CLOSED')
    expect(byId.ended.closed_detected_at).toBe(NOW)
    expect(byId.tonight.status).toBe('OPEN')
  })

  it('읽을 수 없는 종료일시는 바로 닫지 않고 유예기간 규칙을 따른다', () => {
    const { closed } = mergeAuctions([auction('x', '미정')], [], new Set(), NOW)
    expect(closed).toBe(0)
  })

  it('수집 시각을 읽을 수 없으면 아무것도 닫지 않는다', () => {
    const stale = auction('stale', '', { last_seen_at: '2026-01-01T00:00:00.000Z' })
    const { closed } = mergeAuctions([endedThisMorning(), stale], [], new Set(), 'not-a-time')
    expect(closed).toBe(0)
  })
})

describe('buildAuctionShards — 마감임박 목록', () => {
  it('한국 시각으로 이미 끝난 물건은 마감임박 목록에 넣지 않는다', () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(NOW))
    const shards = buildAuctionShards({
      items: [endedThisMorning(), endsTonight()],
      last_update: NOW,
      source: 'onbid',
    })
    const value = (key: string) => shards.find((s: { key: string }) => s.key === key)?.value
    const deadlineIds = value('auction/deadline.json').items.map((it: { id: string }) => it.id)
    expect(deadlineIds).toEqual(['tonight'])

    const sgg = value('auction/sgg/11110.json').items
    expect(sgg.find((it: { id: string }) => it.id === 'ended').status).toBe('CLOSED')
    expect(sgg.find((it: { id: string }) => it.id === 'tonight').status).toBe('OPEN')
  })
})
