/**
 * 정렬했을 때 앞에 오는 N건만 들고 있는 목록.
 *
 * 전국 목록은 몇천 건만 필요한데 그걸 고르려고 전체를 메모리에 올리면, 데이터가
 * 쌓일수록 함수 메모리 한도(1GB)에 가까워진다. 넘칠 때마다 정렬해 잘라 낸다.
 */
export function topList(limit, compare) {
  let items = []
  const trim = () => {
    items.sort(compare)
    if (items.length > limit) items = items.slice(0, limit)
  }
  return {
    add(it) {
      items.push(it)
      if (items.length >= limit * 2) trim()
    },
    /** 정렬된 앞쪽 N건 */
    get() {
      trim()
      return items
    },
  }
}
