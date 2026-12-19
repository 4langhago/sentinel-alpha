// 백그라운드 수집기 — 실제 수집·병합·저장을 하는 곳
//
// 파일 이름의 -background 접미사가 Netlify 백그라운드 함수(최대 15분) 표시다.
// 이름을 바꾸면 60초짜리 일반 함수가 되어 수집이 다시 끝나지 못한다.
//
// 스케줄 함수(refresh-trades, refresh-auctions)가 깨운다. 손으로 돌릴 때:
//   curl -X POST "https://<사이트>/.netlify/functions/collect-worker-background?target=trades" \
//        -H "X-Refresh-Token: <REFRESH_TOKEN>"
// 응답은 항상 빈 202다. 결과는 함수 로그와 /api/health 의 collection 에서 본다.
import { hasValidToken } from './lib/auth.mjs'
import { recordRun } from './lib/runState.mjs'
import { runTradeRefresh } from './lib/refreshTrades.mjs'
import { runAuctionRefresh } from './lib/refreshAuctions.mjs'

/** 수집 단계 예산(초). 15분에서 마지막 호출의 지연과 병합·저장 몫을 뺀 값이다. */
const TRADES_BUDGET_SEC = 600
const AUCTIONS_BUDGET_SEC = 480
/** 하루 8회 실행이 고르게 나눠 쓰도록 한 번에 쓸 수 있는 호출 수를 묶는다. */
const MAX_CALLS = { auctions: 120 }

const RUNNERS = {
  trades: ({ callsLeft }) => {
    const serviceKey = process.env.MOLIT_API_KEY || ''
    if (!serviceKey) return { ok: false, reason: 'MOLIT_API_KEY not set' }
    return runTradeRefresh({
      serviceKey,
      maxCalls: callsLeft,
      maxSeconds: TRADES_BUDGET_SEC,
      log: (m) => console.log('[trades]', m),
    })
  },
  auctions: ({ state, patch, callsLeft }) => {
    const serviceKey = process.env.ONBID_API_KEY || ''
    if (!serviceKey) return { ok: false, reason: 'ONBID_API_KEY not set' }
    const attempts = state.attempts || {}
    return runAuctionRefresh({
      serviceKey,
      maxCalls: callsLeft,
      maxSeconds: AUCTIONS_BUDGET_SEC,
      attempts,
      // 수집 전에 남겨야 한다. 실행이 도중에 강제 종료돼도 다음엔 다른 유형 차례가 된다.
      onStart: (division) => patch({ attempts: { ...attempts, [division]: new Date().toISOString() } }),
      log: (m) => console.log('[auctions]', m),
    })
  },
}

export default async (req) => {
  if (req.method !== 'POST' || !hasValidToken(req)) {
    console.warn('[collect-worker] 인증되지 않은 요청을 무시합니다.')
    return
  }
  const target = new URL(req.url).searchParams.get('target')
  if (!Object.hasOwn(RUNNERS, target)) {
    console.error('[collect-worker] 알 수 없는 target:', target)
    return
  }
  const result = await recordRun(target, RUNNERS[target], MAX_CALLS[target])
  console[result.ok ? 'log' : 'error'](`[${target}] 결과:`, JSON.stringify(result))
}
