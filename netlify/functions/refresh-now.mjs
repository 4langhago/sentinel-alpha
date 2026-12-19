// 수동 수집 트리거
// 배포 직후나 스케줄 사이에 즉시 데이터를 채우고 싶을 때 호출한다.
// 누구나 호출하면 API 일일 호출 한도를 소진시킬 수 있으므로 토큰으로 보호한다.
//
//   curl -X POST "https://<사이트>/trigger/refresh" -H "X-Refresh-Token: <REFRESH_TOKEN>"
//
// 동기 함수라 60초에 잘린다. 범위를 좁힌 확인·보충용이고, 평소 수집과 같은 긴 실행은
// collect-worker-background 를 직접 부른다.
//
// 옵션: ?months=1&max_calls=100&sido=서울  (테스트용으로 범위를 줄일 때)
//   ?reconcile=1  API를 호출하지 않고, 남아있는 시군구 샤드 파일을 전부 직접
//                 읽어 index.json을 다시 만든다. index가 과거 버그로 일부
//                 지역을 잃어버렸을 때 재수집 없이 복구하는 용도.
import { getStore } from '@netlify/blobs'
import { writeShardsToStore, reconcileFromShards, readShard, progressFrom } from './lib/storage.mjs'
import { runTradeRefresh } from './lib/refreshTrades.mjs'
import { hasValidToken } from './lib/auth.mjs'
import { isRunning, readRunState, recordRun } from './lib/runState.mjs'
import { ALL_SGG } from './lib/regionCodes.mjs'

const json = (body, status = 200) =>
  new Response(JSON.stringify(body, null, 2), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  })

export default async (req) => {
  if (req.method !== 'POST') return json({ detail: 'POST로 호출하세요.' }, 405)

  if (!process.env.REFRESH_TOKEN) {
    return json({ detail: 'REFRESH_TOKEN 환경변수가 설정되지 않아 수동 트리거가 비활성 상태입니다.' }, 503)
  }
  if (!hasValidToken(req)) return json({ detail: '인증 실패' }, 401)

  const url = new URL(req.url)
  /** 숫자 파라미터. 숫자가 아니면 기본값을 쓴다(NaN이 들어가면 상한이 통째로 풀린다). */
  const num = (name, fallback, min, max) => {
    const v = Number(url.searchParams.get(name) || fallback)
    return Math.min(max, Math.max(min, Number.isFinite(v) ? v : fallback))
  }

  // ?target=auctions 로 공매 수집도 같은 토큰 보호 아래 즉시 돌릴 수 있다.
  // 실거래와 스토어·예산이 완전히 분리돼 있어 서로 영향을 주지 않는다.
  if (url.searchParams.get('target') === 'auctions') {
    const onbidKey = process.env.ONBID_API_KEY || ''
    if (!onbidKey) return json({ detail: 'ONBID_API_KEY가 설정되지 않았습니다.' }, 503)

    // 스케줄 함수와 같은 코드를 쓴다. 예전엔 여기서 따로 전량 수집을 호출해,
    // 스케줄만 증분으로 고쳤을 때 수동 트리거가 옛 동작으로 남을 뻔했다.
    const { runAuctionRefresh, DEFAULT_COLLECT_BUDGET_SEC } = await import('./lib/refreshAuctions.mjs')

    // 백그라운드 수집과 겹치면 서로의 저장을 덮어쓰므로 같은 실행 기록으로 막는다.
    const result = await recordRun('auctions', ({ callsLeft }) => runAuctionRefresh({
      serviceKey: onbidKey,
      maxCalls: callsLeft,
      // 이 함수는 60초에 잘린다. 예전엔 기본 120초를 줬는데, 수집만 하다 저장까지 못 갔다.
      // 저장·병합 몫을 남겨 스케줄과 같은 예산을 기본으로 쓴다.
      maxSeconds: num('max_seconds', DEFAULT_COLLECT_BUDGET_SEC, 3, 25),
      // ?full=1 이면 증분 가능해도 전량으로 훑는다. 인덱스가 어긋났을 때 쓴다.
      forceFull: url.searchParams.get('full') === '1',
      log: (m) => console.log('[refresh-now:auctions]', m),
    }), num('max_calls', 400, 1, 1000))

    return json({ target: 'auctions', ...result }, result.ok ? 200 : 502)
  }

  if (url.searchParams.get('reconcile') === '1') {
    if (isRunning(await readRunState('trades'))) {
      return json({ ok: false, detail: '수집이 진행 중입니다. 끝난 뒤 다시 시도하세요.' }, 409)
    }
    const { items, found, missing } = await reconcileFromShards(ALL_SGG)
    if (items.length === 0) return json({ ok: false, detail: '복구할 샤드가 없습니다.' }, 404)
    // 복구는 "샤드 파일이 진실"이라는 전제로 index를 다시 쓰는 작업이라
    // 축소 가드(기존보다 줄면 거부)를 의도적으로 통과시킨다.
    const prevIdx = await readShard('index.json')
    const count = await writeShardsToStore(
      getStore('trades'),
      {
        items,
        last_update: new Date().toISOString(),
        source: prevIdx?.source || 'molit',
        months: prevIdx?.months || [],
        sgg_progress: progressFrom(prevIdx),
        stats: { ...(prevIdx?.stats || {}), reconciled_at: new Date().toISOString() },
      },
      { force: true }
    )
    return json({ ok: true, reconciled: true, items: items.length, sgg_found: found.length, sgg_missing: missing, shards: count })
  }

  const serviceKey = process.env.MOLIT_API_KEY || ''
  if (!serviceKey) return json({ detail: 'MOLIT_API_KEY가 설정되지 않았습니다.' }, 503)

  const sidoParam = url.searchParams.get('sido')

  const result = await recordRun('trades', ({ callsLeft }) => runTradeRefresh({
    serviceKey,
    // 안 주면 지역마다 마지막 수집 이후를 채운다.
    months: url.searchParams.get('months') ? num('months', 3, 1, 12) : undefined,
    maxCalls: callsLeft,
    // 병합·저장 몫을 남겨 60초 안에 끝나게 한다.
    maxSeconds: num('max_seconds', 20, 3, 25),
    sidoFilter: sidoParam ? sidoParam.split(',').map((s) => s.trim()).filter(Boolean) : undefined,
    log: (m) => console.log('[refresh-now]', m),
  }), num('max_calls', 900, 1, 1000))

  return json(result, result.ok ? 200 : 502)
}

export const config = {
  // api.mjs가 '/api/*' 와일드카드를 쓰므로 경로 충돌을 피해 별도 접두어를 사용한다.
  path: '/trigger/refresh',
}
