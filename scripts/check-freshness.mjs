// 운영 사이트의 수집이 살아 있는지 확인한다. 멈췄으면 종료 코드 1.
//
//   npm run check:freshness
//
// GitHub Actions(.github/workflows/data-freshness.yml)가 매일 돌린다. 실패하면 GitHub가
// 메일을 보낸다. Netlify 밖에서 보는 이유: 사이트가 통째로 멈추면 그 안에 둔 알림도
// 함께 멈춘다.
import { pathToFileURL } from 'node:url'

const HEALTH_URL = process.env.HEALTH_URL || 'https://auction-insight-kr.netlify.app/api/health'
const HOUR = 3_600_000

/** 실거래는 하루 1회, 공매는 3시간마다 돈다. 한두 번 걸러진 것으로는 울리지 않게 잡는다. */
const MAX_AGE_HOURS = { trades: 50, auctions: 24 }
/** 공매 재산유형 하나하나가 이보다 오래 갱신되지 않으면 그 유형만 막힌 것이다. */
const MAX_DIVISION_AGE_HOURS = 96

/**
 * @param {object} health /api/health 응답
 * @returns {string[]} 문제 목록. 비어 있으면 정상이다.
 */
export function findProblems(health, now = Date.now()) {
  const age = (iso) => (iso ? (now - Date.parse(iso)) / HOUR : Infinity)
  const ago = (iso) => (iso ? `${Math.round(age(iso))}시간 전(${iso})` : '기록 없음')
  const problems = []

  for (const [target, label] of [['trades', '실거래'], ['auctions', '공매']]) {
    const run = health?.collection?.[target]
    if (age(run?.last_success_at) > MAX_AGE_HOURS[target]) {
      problems.push(
        `${label} 수집이 멈췄습니다 — 마지막 성공 ${ago(run?.last_success_at)}, ` +
          `연속 실패 ${run?.consecutive_failures ?? '?'}회, 데이터 기준 ${ago(run?.data_updated_at)}`
      )
    }
  }
  const overdue = health?.collection?.trades?.overdue_regions
  if (overdue > 0) problems.push(`실거래가 보름 넘게 갱신되지 않은 시군구가 ${overdue}곳 있습니다.`)
  for (const [code, mark] of Object.entries(health?.collection?.auctions?.division_watermarks || {})) {
    if (age(mark) > MAX_DIVISION_AGE_HOURS) {
      problems.push(`공매 재산유형 ${code} 갱신이 밀렸습니다 — 마지막 완주 ${ago(mark)}`)
    }
  }
  if (health?.is_live !== true) problems.push('실거래 화면이 샘플 데이터를 보여주고 있습니다.')
  return problems
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  let problems
  try {
    const res = await fetch(HEALTH_URL, { signal: AbortSignal.timeout(30_000) })
    problems = res.ok ? findProblems(await res.json()) : [`상태 API 응답 이상: HTTP ${res.status}`]
  } catch (e) {
    problems = [`상태 API에 연결하지 못했습니다: ${e.message}`]
  }
  for (const p of problems) console.error(`✖ ${p}`)
  if (problems.length === 0) console.log('✔ 실거래·공매 수집이 정상입니다.')
  process.exitCode = problems.length ? 1 : 0
}
