// 온비드 공매 물건 수집 — Netlify Scheduled Function
//
// 실거래(refresh-trades)와 별도 스케줄·별도 스토어다. 공매는 입찰 시작·종료가
// 일 단위로 움직여 하루 1회로는 마감 정보가 늦다.
import { triggerWorker } from './lib/triggerWorker.mjs'

export default () => triggerWorker('auctions')

export const config = {
  /**
   * 3시간마다 실행한다. 한 실행이 재산유형 하나를 처리하므로 4종을 하루 2회씩 돈다.
   *
   * 호출 비용은 평소 회당 1~4회, 하루 32회 남짓이다. 오래 멈췄다 살아나 전량을
   * 다시 훑을 때만 늘어나며, 그때도 실행당 120회로 묶여 있다(collect-worker-background).
   */
  schedule: '0 */3 * * *',
}
