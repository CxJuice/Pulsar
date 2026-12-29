import { watch } from 'vue'

// Leave time for the renderer to respond before the desktop's 60s close timeout.
export function waitForIdle(busy: () => boolean, message: string, timeoutMs = 55_000): Promise<void> {
  if (!busy()) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const stop = watch(busy, pending => {
      if (pending) return
      clearTimeout(timeout)
      stop()
      resolve()
    }, { flush: 'post' })
    const timeout = setTimeout(() => { stop(); reject(new Error(message)) }, timeoutMs)
  })
}
