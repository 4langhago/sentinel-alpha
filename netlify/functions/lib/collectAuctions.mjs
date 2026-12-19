// 온비드 공매 물건 수집기
//
// collect.mjs(실거래)의 공매 버전이지만 호출 계획의 성격이 다르다:
//   실거래는 "시군구 × 종목 × 월"을 순회해야 하지만,
//   공매는 재산유형(4개)만 지정하면 전국이 한 번에 나오고 페이지네이션만 하면 된다.
//   그래서 계획은 훨씬 단순하고, 대신 페이지 수가 많아 예산 관리가 중요하다.
//
// 예산: data.go.kr 개발계정은 서비스당 1,000회/일이다. 하루 2회 실행하므로
// 회당 400회를 상한으로 둔다(여유 200회는 수동 트리거·재시도용).
import { fetchAuctionPage } from './onbid.mjs'
import { PROPERTY_DIVISIONS } from './onbidCodes.mjs'

/**
 * 한 번의 수집이 쓸 수 있는 최대 API 호출 수.
 *
 * 전량(4개 재산유형 약 7만 건)은 500건 페이지로 140여 회면 끝난다. 400을 상한으로 두면
 * 매 실행이 전국을 다 훑고도 여유가 있고, 하루 2회 실행해도 개발계정 한도(1,000회/일)의
 * 3할이면 충분하다. 나머지는 수동 트리거·재시도 몫이다.
 */
export const DEFAULT_MAX_CALLS = 400
/**
 * 한 페이지당 건수.
 *
 * 실측(2026-08-31) 처리량: 200건/9.2초(22건/s), 500건/5.0초(100건/s), 1000건/14.7초(68건/s).
 * 500이 가장 빠르다 — 더 키우면 응답 본문이 커져(1000건=2.6MB) 오히려 느려지고
 * 타임아웃 위험도 올라간다. 전량(약 7만 건)이 140여 회 호출로 끝난다.
 */
const ROWS_PER_PAGE = 500

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * 치명적 오류인지 판정한다.
 * 키/활용신청/한도 문제는 재시도해도 소용없고, 이때 수집 결과로 기존 데이터를
 * 덮어쓰면 화면이 통째로 비어버린다 — 호출자가 저장 자체를 건너뛰게 만들어야 한다.
 */
const isFatal = (msg) =>
  /등록되지 않은|SERVICE_KEY|활용기간|DEADLINE|SERVICE_ACCESS_DENIED|PERMISSION_DENIED|LIMITED_NUMBER/i.test(
    msg
  ) && !/PER_SECOND/i.test(msg) // 초당 한도는 잠시 뒤 다시 하면 된다

/**
 * 전국 공매 물건을 수집한다.
 *
 * @param {object} opts
 * @param {string} opts.serviceKey ONBID_API_KEY
 * @param {string[]} [opts.divisions] 재산유형코드 목록. 기본은 물건이 존재하는 4종 전부.
 * @param {string[]} [opts.sidoFilter] 시도 약칭 목록. 주면 시도별로 나눠 조회한다.
 * @param {number} [opts.maxCalls]
 * @param {number} [opts.maxItems] 물건 수 상한(로컬 검증용)
 * @param {(msg: string) => void} [opts.onProgress]
 */
export async function collectAuctions({
  serviceKey,
  divisions = PROPERTY_DIVISIONS.map((d) => d.code),
  sidoFilter = null,
  maxCalls = DEFAULT_MAX_CALLS,
  maxItems = Infinity,
  modifiedFrom = '',
  maxSeconds = Infinity,
  /**
   * 이어받을 페이지 번호. 시간 예산에 걸려 중간에 끊겼을 때, 다음 실행이
   * 1페이지부터 다시 하지 않고 끊긴 지점부터 잇게 한다.
   *
   * 이게 없으면 한 창을 한 번에 못 끝내는 재산유형은 **영원히 1페이지만**
   * 반복해서, 뒤쪽 페이지의 물건이 갱신되지 않는다(실측: 기타일반재산 755건이
   * 2페이지 필요한데 예산 10초로는 1페이지에서 끊겼다).
   */
  startPage = 1,
  /**
   * 지난 실행이 본 전체 건수. 그사이 앞쪽 물건이 끝나 목록이 줄었으면 뒤쪽이 앞으로
   * 당겨져 있으므로, 줄어든 만큼 페이지를 되돌려 잇는다.
   */
  startTotal = 0,
  onProgress = () => {},
} = {}) {
  const startedAt = Date.now()
  // 한 번의 수집 안에서는 스냅샷 시각을 하나로 고정한다. 물건마다 다른 시각이
  // 찍히면 "이번 수집에서 본 물건"을 시각으로 판별할 수 없어 소멸 감지가 깨진다.
  const seenAt = new Date().toISOString()

  const byId = new Map()
  const errors = []
  let calls = 0
  let fatal = null
  let timedOut = false
  /**
   * 끝까지 훑지 못했는지. 시간 예산뿐 아니라 페이지 오류·호출 예산 소진도 포함한다.
   * 예전에는 시간 초과만 "미완주"로 봐서, 페이지 오류로 뒤쪽을 포기한 실행도
   * 워터마크를 전진시켰다 — 못 본 물건이 다시는 조회되지 않았다.
   */
  let incomplete = false
  /** 끊긴 지점. 다음 실행이 여기서부터 잇는다. */
  let resumePage = 1
  let lastTotal = startTotal
  const stopAt = (pageNo) => {
    incomplete = true
    resumePage = pageNo
  }
  const elapsedSec = () => (Date.now() - startedAt) / 1000

  // 시도를 주면 (재산유형 × 시도)로 쪼갠다. 압류재산 하나가 5만 건이라 한 번에 훑으면
  // 260회 넘게 걸려 실행 시간이 길어지는데, 시도로 나누면 몇 번에 걸쳐 이어받을 수 있다.
  const sidos = sidoFilter && sidoFilter.length ? sidoFilter : [null]

  outer: for (const prptDivCd of divisions) {
    const divLabel = PROPERTY_DIVISIONS.find((d) => d.code === prptDivCd)?.label || prptDivCd

    for (const sido of sidos) {
      const label = sido ? `${divLabel}/${sido}` : divLabel
      let pageNo = startPage
      let total = null
      /** 끝까지 본 것이 확인됐는지. 어떤 이유로 나왔든 확인이 안 됐으면 미완주다. */
      let finished = false

      while (calls < maxCalls && byId.size < maxItems) {
        // 시간 예산 초과. Netlify 함수는 무한정 돌 수 없어, 남은 구간을 포기하고
        // 지금까지 모은 것만 저장한다. 병합 저장이라 다음 실행이 이어받는다.
        if (elapsedSec() > maxSeconds) {
          timedOut = true
          stopAt(pageNo)
          errors.push(
            `${label} p${pageNo}: 시간 예산(${maxSeconds}초) 초과로 중단 — 다음 실행이 이 페이지부터 잇습니다`
          )
          break outer
        }
        // 한 페이지를 최대 2회까지 시도한다.
        // 전량 수집은 100회가 넘는 연속 호출이라 중간에 네트워크가 한 번 튀는 일이 흔한데,
        // 첫 실패에 바로 포기하면 그 뒤 페이지 전부(수만 건)를 조용히 잃는다.
        let page = null
        let lastErr = null
        for (let attempt = 0; attempt < 2 && calls < maxCalls; attempt++) {
          try {
            calls++
            page = await fetchAuctionPage({
              serviceKey,
              prptDivCd,
              sido: sido || '',
              pageNo,
              numOfRows: ROWS_PER_PAGE,
              seenAt,
              modifiedFrom,
            })
            lastErr = null
            break
          } catch (e) {
            lastErr = e
            // 키·활용신청·한도 문제는 재시도해도 같은 결과다. 즉시 중단한다.
            if (isFatal(e.message)) break
            await sleep(1000)
          }
        }
        if (lastErr) {
          errors.push(`${label} p${pageNo}: ${lastErr.message}`)
          if (isFatal(lastErr.message)) {
            fatal = lastErr.message
            stopAt(pageNo)
            break outer
          }
          // 두 번 다 실패했으면 이 구간만 포기하고 다음으로 넘어간다.
          break
        }
        if (!page) break

        // 전량을 이어받는데 갑자기 0건이면 다 끝난 게 아니라 응답이 이상한 것이다.
        if (page.total === 0 && startTotal > 0 && !modifiedFrom) {
          errors.push(`${label} p${pageNo}: 전체 0건 응답 (지난번 ${startTotal}건)`)
          break
        }
        const isFirst = total === null
        // 훑는 동안에도 목록은 줄고 늘어난다. 끝 판정은 최신 건수로 한다.
        if (isFirst || page.total > 0) total = page.total
        lastTotal = total
        if (isFirst) {
          const shrunk = Math.ceil((startTotal - total) / ROWS_PER_PAGE)
          if (pageNo > 1 && shrunk > 0) {
            pageNo = Math.max(1, pageNo - shrunk)
            onProgress(`${label}: 목록이 ${startTotal - total}건 줄어 p${pageNo}로 되돌립니다`)
            continue
          }
          if (total > 0) onProgress(`${label}: 전체 ${total.toLocaleString()}건`)
        }
        if (page.items.length === 0) {
          // 아직 남은 물건이 있는데 빈 페이지가 왔다면 끝이 아니라 응답 이상이다.
          if ((pageNo - 1) * ROWS_PER_PAGE >= total) finished = true
          else errors.push(`${label} p${pageNo}: 빈 응답 (전체 ${total}건)`)
          break
        }

        for (const it of page.items) byId.set(it.id, it)

        if (pageNo * ROWS_PER_PAGE >= total) {
          finished = true
          break
        }
        pageNo++
        // 초당 호출 한도(코드 23)에 걸리지 않도록 최소한의 간격을 둔다.
        await sleep(120)
      }

      if (!finished) stopAt(pageNo)
      onProgress(`${label} ${finished ? '완료' : `p${pageNo}에서 중단`} — 누적 ${byId.size.toLocaleString()}건 (호출 ${calls}회)`)
      const isLast = prptDivCd === divisions[divisions.length - 1] && sido === sidos[sidos.length - 1]
      if (calls >= maxCalls && !isLast) {
        // 아직 시작도 못 한 구간이 있다. 이번 구간을 마쳤더라도 완주가 아니다.
        if (!incomplete) stopAt(1)
        onProgress(`호출 예산(${maxCalls}회) 소진 — 남은 구간은 다음 실행에서 이어받습니다.`)
        break outer
      }
    }
  }

  const items = [...byId.values()]

  return {
    payload: {
      last_update: seenAt,
      source: 'onbid',
      items,
      stats: {
        calls,
        collected: items.length,
        errors: errors.length,
        elapsed_sec: Math.round((Date.now() - startedAt) / 1000),
      },
    },
    /** 이번 수집에서 실제로 본 물건 id 집합. 소멸 감지(CLOSED 처리)에 쓴다. */
    seenIds: new Set(byId.keys()),
    seenAt,
    errors,
    fatal,
    /** 시간 예산에 걸려 남은 구간을 포기했는지. */
    timedOut,
    /** 이유와 무관하게 끝까지 못 훑었는지. 워터마크 전진 여부를 가른다. */
    incomplete,
    /**
     * 다음 실행이 이어받을 페이지. 완주했으면 1이다(다음엔 새 창을 처음부터 훑는다).
     * 이 값이 없으면 한 창을 한 번에 못 끝내는 재산유형은 1페이지만 무한 반복한다.
     */
    resumePage: incomplete ? resumePage : 1,
    /** 이번에 본 전체 건수. 이어받을 때 startTotal로 돌려준다. */
    total: lastTotal,
  }
}
