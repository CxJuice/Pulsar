import type { StringItem, StringPage } from '~/types/editor'

// Owns cancellation for one editor's paginated list requests. A canceled
// request may still settle; the caller's sequence check decides whether to use it.
export class ListRequestCoordinator {
  private active = new Set<string>()
  private cancel: (id: string) => void
  private nextId: () => string

  constructor(cancel: (id: string) => void, nextId = () => crypto.randomUUID()) {
    this.cancel = cancel
    this.nextId = nextId
  }

  async run<T>(send: (id: string) => Promise<T>): Promise<T> {
    const id = this.nextId()
    this.active.add(id)
    try { return await send(id) }
    finally { this.active.delete(id) }
  }

  cancelAll() {
    for (const id of this.active) this.cancel(id)
    this.active.clear()
  }
}

// Global sorting and full-file prefill must see a complete, ordered list.
// Leave one of the service's four network slots for interactive work.
export async function collectStringPages(
  first: StringPage,
  fetchPage: (page: number) => Promise<StringPage>,
  isCurrent: () => boolean,
  progress?: (completed: number, count: number) => void,
): Promise<StringItem[] | undefined> {
  const { pageSize, rowCount } = first
  const count = Math.max(1, Math.ceil(rowCount / pageSize))
  if (!Number.isSafeInteger(count) || count > 100_000) throw new Error('词条分页数量无效，请缩小筛选范围')
  const pages: StringItem[][] = []
  let next = 2, completed = 0, stopped = false
  function receive(data: StringPage, page: number) {
    const expected = Math.min(pageSize, rowCount - (page - 1) * pageSize)
    if (data.page !== page || data.rowCount !== rowCount || data.pageSize !== pageSize || data.results.length !== expected) {
      throw new Error('词条分页数据不完整或已发生变化，请重新载入')
    }
    pages[page - 1] = data.results
    progress?.(++completed, count)
  }
  receive(first, 1)
  const worker = async () => {
    while (!stopped && isCurrent() && next <= count) {
      const page = next++
      const data = await fetchPage(page)
      if (stopped || !isCurrent()) return
      receive(data, page)
    }
  }
  try {
    await Promise.all(Array.from({ length: Math.min(3, count - 1) }, worker))
  } finally { stopped = true }
  if (!isCurrent()) return
  const rows: StringItem[] = [], ids = new Set<number>()
  for (const page of pages) for (const row of page) {
    if (ids.has(row.id)) throw new Error('词条分页包含重复记录，请重新载入')
    ids.add(row.id)
    rows.push(row)
  }
  return rows
}
