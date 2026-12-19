// 수집 실행 기록
//
// 수집이 조용히 멈춘 것을 아무도 몰랐던 적이 있다(실거래는 배포 후 한 번도 성공하지
// 못했고, 공매는 2026-10-23부터 멈췄는데 12월에야 발견했다). 데이터의 last_update만
// 보면 "바뀐 게 없는 것"과 "수집이 죽은 것"을 구분할 수 없어, 실행 자체를 기록한다.
// /api/health 가 이 값을 보여주고 scripts/check-freshness.mjs 가 매일 확인한다.
import { getStore } from '@netlify/blobs'

const STORE = 'ops'
/**
 * 이보다 오래된 "실행 중" 표시는 죽은 실행이다. 백그라운드 함수의 한도(15분)보다
 * 길게 잡아, 시간 초과 직후 Netlify가 재실행해도 호출 한도를 또 쓰지 않게 한다.
 */
const MAX_RUN_MS = 20 * 60 * 1000
/**
 * 하루(KST) 동안 쓸 수 있는 공공 API 호출 수. 개발계정 한도는 1,000회다.
 * 스케줄과 수동 실행을 합쳐 센다. PC에서 돌린 수집은 여기 잡히지 않는다.
 */
const DAILY_CALLS = { trades: 900, auctions: 960 }
const kstDay = (now = Date.now()) => new Date(now + 9 * 3_600_000).toISOString().slice(0, 10)

/** @param {'trades'|'auctions'} target */
export const readRunState = async (target) => (await getStore(STORE).get(`${target}.json`, { type: 'json' })) || {}

/** 같은 대상을 다른 실행이 처리 중인가. 겹쳐 돌면 서로의 저장을 덮어쓴다. */
export const isRunning = (state, now = Date.now()) =>
  Boolean(state.running_since) && now - Date.parse(state.running_since) < MAX_RUN_MS

/**
 * run을 실행하면서 시작·종료를 기록한다. run이 던져도 실패로 기록하고 삼킨다 —
 * 백그라운드 함수가 오류로 끝나면 Netlify가 두 번 더 실행해 API 호출 한도를 축낸다.
 *
 * 호출 수는 시작할 때 최대치로 잡아 두고 끝나면 실제 값으로 고친다. 도중에 강제
 * 종료된 실행이 쓴 호출이 "안 쓴 것"이 되어 하루 한도를 넘기지 않게 한다.
 * run은 API를 부른 뒤의 실패를 던지지 말고 calls와 함께 돌려줘야 한다.
 *
 * @param {'trades'|'auctions'} target
 * @param {(ctx: {state: object, patch: (p: object) => Promise<void>, callsLeft: number}) => Promise<{ok: boolean, calls?: number}>} run
 * @param {number} [maxCalls] 이번 실행이 쓸 수 있는 호출 수. 하루 남은 양과 비교해 작은 쪽이 callsLeft다.
 */
export async function recordRun(target, run, maxCalls = Infinity) {
  let state = await readRunState(target)
  if (isRunning(state)) return { ok: false, skipped: true, detail: '다른 실행이 진행 중이라 건너뜁니다.' }
  const usedToday = state.calls?.day === kstDay() ? state.calls.count : 0
  const callsLeft = Math.min(DAILY_CALLS[target] - usedToday, maxCalls)
  if (callsLeft <= 0) return { ok: false, skipped: true, detail: '오늘 쓸 수 있는 API 호출을 다 썼습니다.' }

  const patch = async (p) => {
    state = { ...state, ...p }
    await getStore(STORE).setJSON(`${target}.json`, state)
  }
  await patch({
    running_since: new Date().toISOString(),
    calls: { day: kstDay(), count: usedToday + callsLeft },
  })

  let result
  try {
    result = await run({ state, patch, callsLeft })
  } catch (e) {
    console.error(`[${target}] 수집 중 예외:`, e)
    result = { ok: false, reason: 'exception', detail: e.message }
  }

  const now = new Date().toISOString()
  await patch({
    running_since: null,
    last_finished_at: now,
    last_result: result,
    calls: { day: kstDay(), count: usedToday + (result.calls || 0) },
    ...(result.ok
      ? { last_success_at: now, consecutive_failures: 0 }
      : { consecutive_failures: (state.consecutive_failures || 0) + 1 }),
  })
  return result
}
