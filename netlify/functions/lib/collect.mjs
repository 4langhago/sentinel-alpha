// 실거래 수집 로직 (스케줄 함수 / 수동 트리거 / 로컬 스크립트가 공유)
import { fetchTrades, recentMonths, SERVICES, DEFAULT_SERVICE_IDS } from './molit.mjs'
import { ALL_SGG } from './regionCodes.mjs'

// 무료 개발계정은 보통 일 1,000회 제한이라 여유를 두고 상한을 건다.
//
// 전국 계획은 145개 시군구 × 3개월 × 5종목 = 2,175회로 이 예산을 넘는다.
// 즉 한 번의 실행은 전국을 다 돌지 못한다. 시군구마다 마지막 수집 시각을 남기고
// 가장 오래된 곳부터 이어 돌아 며칠에 걸쳐 전국을 훑으며, 저장 시에는 반드시 기존
// 데이터와 병합해야(storage.mergeWithStored) 이번 구간 밖의 지역이 사라지지 않는다.
export const DEFAULT_MAX_CALLS = 900
export const DEFAULT_MONTHS = 3
/** 오래 멈췄다 살아났을 때 한 번에 거슬러 올라갈 최대 개월 수 */
const MAX_CATCH_UP_MONTHS = 12
/**
 * 동시 호출 수. 총 호출 수는 그대로이고 기다리는 시간만 줄인다
 * (함수 실행 시간이 곧 요금이다).
 */
const CONCURRENCY = 4

// 호출 예산을 먼저 배분받는 지역 (수도권·광역시)
const PRIORITY_SIDO = ['서울', '경기', '인천', '부산', '대구', '대전', '광주', '울산', '세종']

/**
 * 이 시군구를 몇 개월치 받아야 빈 달이 안 생기는지.
 *
 * 항상 최근 3개월만 받으면, 수집이 그보다 오래 멈췄다 살아났을 때 그사이 달이
 * 영영 빈다(2026년 8월 말~12월 중단 때 9월이 그랬다). 계약 신고 기한이 30일이라
 * 마지막 수집 때 덜 들어온 **그 전달**부터 채운다.
 */
export function monthsToCover(lastCollectedAt, min = DEFAULT_MONTHS, now = new Date()) {
  const last = new Date(lastCollectedAt || NaN)
  if (Number.isNaN(last.getTime())) return min
  const gap = (now.getFullYear() - last.getFullYear()) * 12 + now.getMonth() - last.getMonth() + 2
  return Math.max(min, Math.min(MAX_CATCH_UP_MONTHS, gap))
}

/**
 * 호출 계획 생성: 시군구마다 최근 N개월 × 전체 종목.
 *
 * 전국 계획이 하루 예산보다 커서 한 번에 다 돌 수 없다. 그래서 **시도한 지 가장 오래된
 * 시군구부터** 돈다. 실행이 끊기거나 며칠 걸러도 못 돈 곳이 다음 실행의 맨 앞에 온다.
 * 성공이 아니라 시도 시각을 쓰는 이유: 한 종목의 API만 고장 나면 어느 지역도 완료되지
 * 않는데, 성공 시각으로 줄을 세우면 같은 지역만 매일 다시 받고 나머지는 영영 못 돈다.
 * 같은 순위 안에서는 수도권·광역시가 먼저다.
 *
 * @param {number} [opts.months] 주면 그 개월 수로 고정한다. 안 주면 지역마다 빈 달을 채운다.
 * @param {Record<string, {done: string|null, tried: string}>} [opts.progress] storage.progressFrom 참고
 * @param {Date} [opts.now] 기준 시각 (테스트용)
 */
export function buildPlan({
  months,
  serviceIds = DEFAULT_SERVICE_IDS,
  sidoFilter,
  progress = {},
  now = new Date(),
} = {}) {
  const svcList = serviceIds.map((id) => SERVICES[id]).filter(Boolean)
  if (svcList.length === 0) throw new Error(`알 수 없는 수집 종목: ${serviceIds.join(', ')}`)

  let targets = ALL_SGG
  if (sidoFilter?.length) targets = targets.filter((s) => sidoFilter.includes(s.sido))

  const priority = targets.filter((s) => PRIORITY_SIDO.includes(s.sido))
  const rest = targets.filter((s) => !PRIORITY_SIDO.includes(s.sido))
  const triedAt = (s) => Date.parse(progress[s.code]?.tried || '') || 0
  const ordered = [...priority, ...rest].sort((a, b) => triedAt(a) - triedAt(b))

  const plan = []
  for (const sgg of ordered) {
    const n = months || monthsToCover(progress[sgg.code]?.done, DEFAULT_MONTHS, now)
    for (const ym of recentMonths(n, now)) {
      for (const svc of svcList) plan.push({ sgg, ym, svc })
    }
  }
  return plan
}

/**
 * 키/권한 관련 오류. data.go.kr은 "활용신청하지 않은 서비스"에도
 * 키 자체가 잘못됐을 때와 똑같이 code 30(등록되지 않은 서비스키)을 반환한다.
 * 따라서 이 오류만으로는 "키가 틀렸다"고 단정할 수 없다.
 */
const isKeyOrPermissionError = (msg) =>
  /서비스키|SERVICE_KEY|등록되지|활용신청|SERVICE_ACCESS_DENIED|허용되지/i.test(msg)

/** 호출 한도 초과 등 더 진행해도 의미 없는 오류 */
const isQuotaError = (msg) => /LIMITED_NUMBER|요청제한|초과/i.test(msg) && !/PER_SECOND|초당/i.test(msg)

/** 호출 예산을 다 썼다는 신호. API 오류가 아니므로 실패로 세지 않는다. */
class CallBudgetError extends Error {}

/**
 * 실거래를 수집해 정규화된 payload를 만든다.
 * @param {object} opts
 * @param {string} opts.serviceKey
 * @param {number} [opts.months] 안 주면 지역마다 마지막 수집 이후 빈 달을 채운다 (buildPlan 참고)
 * @param {number} [opts.maxCalls]
 * @param {number} [opts.maxSeconds] 시간 예산. 넘으면 새 호출을 멈추고 받은 것까지만 돌려준다.
 * @param {string[]} [opts.sidoFilter] 특정 시도만 수집 (테스트용)
 * @param {string[]} [opts.serviceIds] 수집할 종목 (기본: 전체)
 * @param {Record<string, {done: string|null, tried: string}>} [opts.progress] 지금까지의 시군구별 진행 기록
 * @param {string[]} [opts.knownTypes] 이미 데이터를 갖고 있는 property_type 목록. 여기 있는
 *   종목의 키 거부는 "미신청"이 아니라 장애로 본다.
 * @param {(msg: string) => void} [opts.onProgress]
 */
export async function collectTrades({
  serviceKey,
  months,
  maxCalls = DEFAULT_MAX_CALLS,
  maxSeconds = Infinity,
  sidoFilter,
  serviceIds = DEFAULT_SERVICE_IDS,
  progress = {},
  knownTypes = [],
  onProgress = () => {},
} = {}) {
  if (!serviceKey) throw new Error('MOLIT_API_KEY가 설정되지 않았습니다.')

  const started = Date.now()
  const plan = buildPlan({ months, sidoFilter, serviceIds, progress })
  const items = []
  const errors = []
  let calls = 0
  let cancelled = 0
  let succeeded = 0
  let fatal = null
  /** 더 진행하지 않는 이유. 'calls' | 'time' | 'quota' | 'rejected' */
  let stopped = null

  // 활용신청하지 않은 서비스는 계속 호출해봐야 실패하므로 거듭 거부되면 건너뛴다.
  // (전체 수집을 중단시키지는 않는다 — 신청한 서비스만이라도 수집해야 한다.)
  // 한 번의 거부로 판단하지 않는 이유: data.go.kr은 장애 때도 같은 코드를 준다.
  const MAX_REJECTIONS = 3
  const rejections = new Map() // serviceId → 거부 횟수
  const disabled = new Map() // serviceId → 사유
  const working = new Set(Object.values(SERVICES).filter((v) => knownTypes.includes(v.propertyType)).map((v) => v.id))
  const serviceCount = new Set(plan.map((p) => p.svc.id)).size

  // 시군구별 남은 조회 수. 0이 된 곳만 "다 받았다"고 기록한다. 중간에 끊긴 곳을
  // 다 받은 것으로 치면 못 받은 달·종목이 다음 차례까지 조용히 빈다.
  const remaining = new Map()
  const plannedMonths = new Map() // code → Set<ym>
  for (const { sgg, ym } of plan) {
    remaining.set(sgg.code, (remaining.get(sgg.code) || 0) + 1)
    if (!plannedMonths.has(sgg.code)) plannedMonths.set(sgg.code, new Set())
    plannedMonths.get(sgg.code).add(ym)
  }
  const rowCount = new Map() // code → 받은 거래 수
  // 시군구별로 아직 시도하지 못한 조회 수. 예산이 떨어져 중간에 끊긴 지역은 "시도함"으로
  // 남기지 않아, 줄 맨 뒤로 밀리지 않고 다음 실행의 맨 앞에서 다시 시작한다.
  const untried = new Map(remaining)
  const attempted = (code) => untried.set(code, untried.get(code) - 1)
  const settle = (code) => remaining.set(code, remaining.get(code) - 1)

  const beforeCall = () => {
    if (calls >= maxCalls) throw new CallBudgetError()
    calls++
    if (calls % 50 === 0) onProgress(`${calls}회 호출 · 누적 ${items.length}건`)
  }

  let next = 0
  const worker = async () => {
    while (!stopped && next < plan.length) {
      if ((Date.now() - started) / 1000 > maxSeconds) {
        stopped = 'time'
        return
      }
      const { sgg, ym, svc } = plan[next++]
      if (disabled.has(svc.id)) {
        attempted(sgg.code)
        // 원래 되던 종목이 막힌 것이면 이 지역은 덜 받은 것이다. 완료로 치지 않는다.
        if (!working.has(svc.id)) settle(sgg.code)
        continue
      }
      try {
        const rows = await fetchTrades({ serviceKey, service: svc, lawdCd: sgg.code, dealYmd: ym, beforeCall })
        succeeded++
        attempted(sgg.code)
        working.add(svc.id)
        rejections.delete(svc.id) // 이어서 거부될 때만 막힌 것으로 본다
        cancelled += rows.cancelledCount || 0
        rowCount.set(sgg.code, (rowCount.get(sgg.code) || 0) + rows.length + (rows.cancelledCount || 0))
        for (const r of rows) items.push({ ...r, sido: sgg.sido, sgg: sgg.sgg, region_name: sgg.name })
        settle(sgg.code)
      } catch (e) {
        if (e instanceof CallBudgetError) {
          stopped ||= 'calls'
          return
        }
        attempted(sgg.code)
        errors.push(`${sgg.name}/${ym}/${svc.id}: ${e.message}`)

        if (isQuotaError(e.message)) {
          // 한도에 걸리기 전까지 받은 것은 멀쩡하다. 버리면 하루치 호출을 통째로
          // 날리므로, 한 건도 못 받았을 때만 치명적 오류로 본다.
          stopped = 'quota'
          if (succeeded === 0) fatal = `호출 한도 초과: ${e.message}`
          return
        }

        if (isKeyOrPermissionError(e.message)) {
          const count = (rejections.get(svc.id) || 0) + 1
          rejections.set(svc.id, count)
          if (count === MAX_REJECTIONS) {
            disabled.set(svc.id, e.message)
            onProgress(`${svc.label}은(는) 사용할 수 없어 건너뜁니다 — ${e.message}`)
          }
          if (!working.has(svc.id)) settle(sgg.code)
          // 모든 서비스가 막혔다면 그때는 키 자체 문제로 보고 중단한다.
          if (disabled.size >= serviceCount) {
            stopped = 'rejected'
            if (succeeded === 0) fatal = `모든 서비스가 거부됐습니다: ${[...disabled.values()].join(' / ')}`
            return
          }
        }
      }
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker))

  // 같은 거래가 서비스·월 경계에서 중복 수집될 수 있으므로 id로 제거
  const seen = new Set()
  const deduped = []
  for (const it of items) {
    if (seen.has(it.id)) continue
    seen.add(it.id)
    deduped.push(it)
  }
  deduped.sort((a, b) => b.deal_date.localeCompare(a.deal_date))

  // 다 받은 지역만 done을 전진시킨다. 종목을 좁혔거나, 빈 달을 채우기에 모자란 기간만
  // 받았거나, 거래가 한 건도 없었다면(지역코드가 폐지됐을 때 이렇게 온다) 완료가 아니다.
  const at = new Date(started).toISOString()
  const allServices = DEFAULT_SERVICE_IDS.every((id) => serviceIds.includes(id))
  const nextProgress = { ...progress }
  const completedSgg = []
  for (const [code, n] of untried) {
    if (n > 0) continue
    const done = progress[code]?.done || null
    const covered = plannedMonths.get(code).size >= monthsToCover(done, DEFAULT_MONTHS, new Date(started))
    const complete = allServices && covered && remaining.get(code) === 0 && rowCount.get(code) > 0
    if (complete) completedSgg.push(code)
    else if (remaining.get(code) === 0 && !rowCount.get(code)) errors.push(`${code}: 거래 0건 — 지역코드를 확인하세요`)
    nextProgress[code] = { done: complete ? at : done, tried: at }
  }

  return {
    payload: {
      items: deduped,
      last_update: new Date().toISOString(),
      source: 'molit',
      months: recentMonths(months || DEFAULT_MONTHS),
      sgg_progress: nextProgress,
      stats: {
        calls,
        planned: plan.length,
        collected: items.length,
        deduped: deduped.length,
        /** 계약 해제로 제외한 건수 */
        cancelled,
        errors: errors.length,
        /** 이번에 빠짐없이 받은 시군구 수 */
        completed_sgg: completedSgg.length,
        /** 계획을 다 못 돌고 멈춘 이유 (다 돌았으면 null) */
        stopped,
        /** 활용신청이 안 돼 건너뛴 서비스 */
        skipped_services: [...disabled.keys()],
        elapsed_sec: Math.round((Date.now() - started) / 1000),
      },
    },
    completedSgg,
    errors,
    fatal,
  }
}
