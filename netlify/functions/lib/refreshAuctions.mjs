// 공매 갱신 한 사이클. 스케줄 함수와 수동 트리거가 **같은 코드**를 쓴다.
//
// 예전에는 두 진입점이 각자 수집·병합·저장을 호출해서, 한쪽만 고치면 다른 쪽이
// 조용히 옛 동작으로 남았다(수동 트리거는 전량 수집을 하고 있었다).
//
// ── 왜 증분인가 ──────────────────────────────────────────────
// 전량 수집은 143회 호출·25분이 걸린다. 매 실행 전량을 받던 예전 구조는 한 번도
// 완주하지 못해, 배포해두고도 데이터가 갱신되지 않았다.
//
// API의 mdfcnYmdStart/End(최종수정일 범위)로 바뀐 물건만 받으면 회당 7회 호출·
// 20초면 끝난다. 실측(2026-09-04, 압류재산): 전체 54,849건 중 최근 1일 수정분 137건.
//
// ── 중간에 잘려도 안전한가 ────────────────────────────────────
//   1. 시간 예산. 넘으면 수집을 멈추고 지금까지 것만 저장한다.
//   2. 병합 저장. 이번에 못 받은 물건은 기존 값이 그대로 남는다.
//   3. 워터마크. 끝까지 훑은 뒤에만 "여기까지 봤다"를 전진시킨다. 잘린 실행은
//      커서(어느 페이지까지 봤는지)만 남기고, 다음 실행이 거기서 잇는다.
//   4. 전량도 커서로 잇는다. 예전에는 14일 넘게 멈추면 전량 모드가 되는데 전량은
//      매번 1페이지부터 다시 시작해, 한 번에 못 끝내면 영원히 복구되지 않았다
//      (2026-10-23부터 실제로 멈춰 있었다).
import { getStore } from '@netlify/blobs'
import { collectAuctions } from './collectAuctions.mjs'
import {
  AUCTION_PREFIX,
  mergeAuctionsWithStored,
  writeAuctionShardsToStore,
  readAuctionIndex,
} from './auctionStorage.mjs'
import { PROPERTY_DIVISIONS } from './onbidCodes.mjs'
import { toYmd } from './onbid.mjs'

/**
 * 수집에 쓸 기본 시간 예산(초). 수동 트리거(동기 함수)용으로, 뒤이은 병합·저장
 * 몫을 남긴 값이다. 스케줄 수집은 백그라운드 함수라 훨씬 큰 예산을 직접 넘긴다.
 */
export const DEFAULT_COLLECT_BUDGET_SEC = Number(process.env.AUCTION_COLLECT_BUDGET_SEC || 10)

/**
 * 증분 창의 여유 일수.
 *
 * mdfcnYmd는 **일 단위**라 겹침 1일이 곧 "어제부터"를 뜻한다. 2일로 뒀더니
 * 창이 8,769건(18회 호출·55초)으로 넓어져 함수 한도를 넘겼다 — 1일이면 137건,
 * 1회 호출이다. 실행이 걸러지면 워터마크가 전진하지 않아 창이 자동으로 넓어지므로,
 * 여기서 미리 넉넉히 잡을 이유가 없다. 이건 같은 날 늦게 반영되는 수정분을
 * 놓치지 않기 위한 최소 안전폭이다.
 */
const OVERLAP_DAYS = 1

/**
 * 증분으로 따라잡을 수 있는 최대 공백(일). 이보다 오래 멈췄다면 증분 창이 전량과
 * 다를 바 없고 그사이 사라진 물건도 많아, 전량 모드로 돌린다.
 */
const MAX_INCREMENTAL_GAP_DAYS = 14

/**
 * 재산유형 순환 목록.
 *
 * 한 번에 4종 전부를 훑으면 증분이어도 7회 호출·20초가 걸려 함수 한도에 걸린다.
 * mdfcnYmd가 **일 단위**라 실행을 자주 해도 창이 좁아지지 않으므로, 창을 줄이는
 * 대신 **한 번에 한 종류만** 처리한다. 실행마다 다음 종류로 넘어가고, 각 종류는
 * 자기 워터마크를 따로 갖는다 — 한 종류가 잘려도 다른 종류의 진행이 막히지 않는다.
 *
 * 실측 1일 수정분(2026-09-04): 압류 137건(1회) · 기타일반 1,815건(4회) ·
 * 국유 14건(1회) · 공유 42건(1회). 가장 큰 기타일반도 단독이면 한도 안에 들어간다.
 */
const ROTATION = PROPERTY_DIVISIONS.map((d) => d.code)

/**
 * 이어받을 때 겹쳐 볼 최대 페이지 수(5,000건). 같은 유형의 다음 차례는 12시간쯤 뒤라
 * 그사이 앞쪽 물건이 빠지면 뒤쪽이 앞으로 당겨진다. 빠진 만큼 새 물건이 들어오면 전체
 * 건수로는 알 수 없으므로 넉넉히 겹친다.
 */
const RESUME_OVERLAP_PAGES = 10

/**
 * 이번에 처리할 재산유형을 고른다.
 *
 * 마지막으로 **시도한** 지 가장 오래된 것부터다. 성공 시각(워터마크)으로 고르면
 * 계속 실패하거나 못 끝내는 한 종류가 매번 뽑혀 나머지 셋의 갱신을 막는다.
 * 시도 기록이 같으면(처음이면) 워터마크가 오래된 쪽이 먼저다.
 */
export function pickDivision(marks = {}, attempts = {}) {
  const at = (map, code) => Date.parse(map[code] || '') || 0
  return [...ROTATION].sort((a, b) => at(attempts, a) - at(attempts, b) || at(marks, a) - at(marks, b))[0]
}

/**
 * 재산유형별 워터마크. 유형별 기록이 없는 인덱스(로컬 전량 수집 직후)는 네 종류를
 * 함께 받은 것이므로 같은 시각으로 채운다. 일부만 없다면 그 유형은 받은 적이 없다.
 */
export const marksFrom = (index) => {
  if (index?.division_watermarks || !index?.total_items) return { ...index?.division_watermarks }
  return Object.fromEntries(ROTATION.map((c) => [c, index.incremental_watermark || index.last_update]))
}

/**
 * 전체 워터마크는 "가장 뒤처진 종류"를 따른다. 이 값이 신선도 판정의 기준이므로,
 * 한 종류만 최신이어도 전체가 최신인 척하면 안 된다.
 */
const oldestMark = (marks, fallback) =>
  ROTATION.every((c) => marks[c]) ? ROTATION.map((c) => marks[c]).sort()[0] : fallback

/**
 * @param {object} opts
 * @param {string} opts.serviceKey ONBID_API_KEY
 * @param {number} [opts.maxCalls]
 * @param {number} [opts.maxSeconds]
 * @param {boolean} [opts.forceFull] 증분 가능해도 전량으로 돌린다(수동 복구용)
 * @param {string|null} [opts.divisionOverride] 특정 재산유형만 처리(순환 무시)
 * @param {Record<string, string>} [opts.attempts] 재산유형별 마지막 시도 시각 (pickDivision 참고)
 * @param {(division: string) => Promise<void>} [opts.onStart] 수집 직전에 불린다. 시도 기록용.
 * @param {(msg: string) => void} [opts.log]
 */
export async function runAuctionRefresh({
  serviceKey,
  maxCalls,
  maxSeconds = DEFAULT_COLLECT_BUDGET_SEC,
  forceFull = false,
  divisionOverride = null,
  attempts = {},
  onStart = async () => {},
  log = () => {},
} = {}) {
  // 저장된 인덱스가 있고 충분히 최근이면 증분으로 간다. 스토어가 비어 있으면
  // 증분 결과(수백 건)가 전체로 굳어버리므로 반드시 전량이어야 한다.
  //
  // 읽기 실패를 "없음"으로 치면 안 된다. 다른 재산유형의 워터마크가 빈 채로
  // 덮여 쓰이므로, 실패하면 던져서 이번 실행을 접는다.
  const index = await readAuctionIndex({ requireExists: true })
  const marks = marksFrom(index)

  const division = divisionOverride || pickDivision(marks, attempts)
  await onStart(division)
  const divLabel = PROPERTY_DIVISIONS.find((d) => d.code === division)?.label || division

  const mark = marks[division] || null
  const gapDays = mark ? (Date.now() - new Date(mark).getTime()) / 86400000 : Infinity
  const cursors = { ...(index?.division_cursors || {}) }
  // 예전 형식의 커서(페이지 번호만)는 언제 훑기 시작했는지 알 수 없어 쓰지 않는다.
  const saved = !forceFull && cursors[division]?.page ? cursors[division] : null
  // 전량을 훑던 중이었다면 끝날 때까지 전량으로 잇는다.
  const incremental =
    !forceFull && saved?.mode !== 'full' && Boolean(index?.total_items) && gapDays <= MAX_INCREMENTAL_GAP_DAYS
  const mode = incremental ? 'incremental' : 'full'

  const modifiedFrom = incremental
    ? toYmd(new Date(new Date(mark).getTime() - OVERLAP_DAYS * 86400000))
    : ''

  log(
    incremental
      ? `증분 수집 [${divLabel}] — ${modifiedFrom} 이후 수정분 (마지막 갱신 ${gapDays.toFixed(1)}일 전)`
      : `전량 수집 [${divLabel}] — ${forceFull ? '강제 전량' : index?.total_items ? `공백 ${gapDays.toFixed(1)}일로 증분 불가` : '저장된 데이터 없음'}`
  )

  // 지난 실행이 같은 방식으로 훑다 끊겼다면 그 페이지부터 잇는다.
  const cursor = saved?.mode === mode ? saved : null
  const startPage = cursor?.page || 1
  if (startPage > 1) log(`  이전 실행에 이어 p${startPage}부터 훑습니다.`)

  const { payload, seenIds, seenAt, errors, fatal, timedOut, incomplete, resumePage, total } = await collectAuctions({
    serviceKey,
    divisions: [division],
    modifiedFrom,
    maxCalls,
    maxSeconds,
    startPage,
    startTotal: cursor?.total || 0,
    onProgress: log,
  })

  // 워터마크는 끝까지 훑은 뒤에만, **훑기 시작한 시각**으로 전진시킨다. 여러 번에
  // 나눠 훑었다면 끝난 시각으로 두면 안 된다 — 앞 페이지를 본 뒤 바뀐 물건을 놓친다.
  const passStartedAt = cursor?.startedAt || seenAt
  if (incomplete) {
    // 겹침은 이번에 나간 거리의 절반까지만. 조금밖에 못 나간 실행도 제자리걸음하지 않는다.
    // (목록이 줄어 되돌아간 경우에는 resumePage가 startPage보다 앞일 수 있다.)
    const advanced = Math.max(0, resumePage - startPage)
    const page = resumePage - Math.min(RESUME_OVERLAP_PAGES, Math.floor(advanced / 2))
    cursors[division] = { page, mode, startedAt: passStartedAt, total }
  } else {
    marks[division] = passStartedAt
    delete cursors[division]
  }

  // 저장 실패를 던지면 이번에 쓴 호출 수가 기록되지 않아 같은 날 한도를 넘길 수 있다.
  const saveFailed = (e) => ({
    ok: false,
    reason: 'save_failed',
    detail: e.message,
    division: divLabel,
    calls: payload.stats.calls,
    errors: errors.slice(0, 5),
  })

  // 키·활용신청·한도 문제. 재시도해도 소용없다. 그 전에 받은 페이지가 있으면
  // 버리지 않고 아래에서 병합해 저장한다(커서가 남아 다음에 이어받는다).
  if (fatal && payload.items.length === 0) return { ok: false, fatal, division: divLabel, calls: payload.stats.calls, errors: errors.slice(0, 5) }

  if (payload.items.length === 0) {
    // 증분에서 0건은 "바뀐 게 없다", 이어받던 중의 0건은 "남은 게 없다"는 정상 상태다.
    // 처음부터 훑은 전량이 0건이면 응답이 이상한 것이다.
    const noChange = (incremental || startPage > 1) && !incomplete && errors.length === 0
    // 확인은 했으므로 워터마크는 전진시킨다. 안 그러면 변동이 드문 유형은 공백이
    // 쌓여 전량 모드로 넘어간다.
    if (noChange) {
      const saved = await getStore('auctions')
        .setJSON(`${AUCTION_PREFIX}/index.json`, {
          ...index,
          division_watermarks: marks,
          division_cursors: cursors,
          incremental_watermark: oldestMark(marks, seenAt),
        })
        .catch((e) => e)
      if (saved instanceof Error) return saveFailed(saved)
    }
    return {
      ok: noChange,
      incremental,
      division: divLabel,
      collected: 0,
      calls: payload.stats.calls,
      detail: noChange ? '변경된 물건이 없습니다.' : '수집 0건 — 기존 데이터를 유지합니다.',
      errors: errors.slice(0, 5),
    }
  }

  // 이번에 안 보인 물건은 지우지 않고 CLOSED로 남긴다(mergeAuctionsWithStored 안에서 처리).
  const finalPayload = await mergeAuctionsWithStored(payload, seenIds, seenAt, log).catch((e) => e)
  if (finalPayload instanceof Error) return saveFailed(finalPayload)
  if (!finalPayload) {
    return {
      ok: false,
      reason: 'merge_check_failed',
      detail: '기존 데이터를 온전히 읽지 못해 저장을 건너뛰었습니다.',
      calls: payload.stats.calls,
    }
  }

  const shards = await writeAuctionShardsToStore(
    getStore('auctions'),
    {
      ...finalPayload,
      division_watermarks: marks,
      division_cursors: cursors,
      incremental_watermark: oldestMark(marks, seenAt),
    },
    // 바뀐 지역의 샤드만 쓴다. 강제 전량은 어긋난 저장소를 되돌리는 용도라 전부 쓴다.
    forceFull
      ? {}
      : {
          touchedSggCodes: finalPayload.touchedSggCodes,
          touchedSidos: finalPayload.touchedSidos,
          touchedOrphan: finalPayload.touchedOrphan,
        }
  ).catch((e) => e)
  if (shards instanceof Error) return saveFailed(shards)

  log(
    `샤드 ${shards}개 저장 — ${payload.stats.collected}건 수집 ` +
      `(호출 ${payload.stats.calls}회, 실패 ${payload.stats.errors}건, ${payload.stats.elapsed_sec}초` +
      `${incomplete ? `, 중단 — 다음에 p${cursors[division].page}부터 이어받음` : ''})`
  )
  if (errors.length) log(`실패 예시: ${errors.slice(0, 3).join(' | ')}`)

  return {
    ok: !fatal,
    fatal,
    incremental,
    division: divLabel,
    timedOut,
    incomplete,
    shards,
    ...payload.stats,
    errors: errors.slice(0, 5),
  }
}
