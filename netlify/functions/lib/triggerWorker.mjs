/**
 * 백그라운드 수집 함수를 깨운다.
 *
 * 스케줄 함수는 30초에 잘려 수집·병합·저장을 끝내지 못한다. 그래서 스케줄은 시작
 * 신호만 보내고, 실제 일은 15분까지 돌 수 있는 collect-worker-background 가 한다.
 * @param {'trades'|'auctions'} target
 */
export async function triggerWorker(target) {
  const token = process.env.REFRESH_TOKEN || ''
  const origin = process.env.URL || ''
  if (!token || !origin) {
    console.error(`[${target}] REFRESH_TOKEN 또는 URL 이 없어 수집을 시작하지 못했습니다.`)
    return new Response('not configured', { status: 200 })
  }
  const res = await fetch(`${origin}/.netlify/functions/collect-worker-background?target=${target}`, {
    method: 'POST',
    headers: { 'X-Refresh-Token': token },
    signal: AbortSignal.timeout(20_000),
  })
  // 백그라운드 함수는 접수만 되면 202를 준다. 수집 결과는 실행 기록(runState)에 남는다.
  if (res.status === 202) console.log(`[${target}] 백그라운드 수집을 시작했습니다.`)
  else console.error(`[${target}] 백그라운드 수집 시작 실패: HTTP ${res.status}`)
  return new Response(null, { status: 200 })
}
