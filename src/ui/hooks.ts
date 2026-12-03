import { useCallback, useEffect, useRef, useState } from 'react'
import { ApiError, NetworkError } from '../api/types'

export interface PollState<T> {
  data: T | null
  error: ApiError | null
  /** API не отвечает (перезапуск бэкенда, обрыв сети) — опрос продолжается */
  offline: boolean
  loading: boolean
  reload: () => void
}

/**
 * Опрос раз в interval мс. Сетевые ошибки не останавливают опрос.
 * stop(data) → true: опрос прекращается, пока не вызовут reload().
 */
export function usePoll<T>(
  fn: () => Promise<T>,
  opts: { interval: number; deps: unknown[]; enabled?: boolean; stop?: (v: T) => boolean },
): PollState<T> {
  const [data, setData] = useState<T | null>(null)
  const [error, setError] = useState<ApiError | null>(null)
  const [offline, setOffline] = useState(false)
  const [loading, setLoading] = useState(true)
  const [nonce, setNonce] = useState(0)
  const fnRef = useRef(fn)
  const stopRef = useRef(opts.stop)
  fnRef.current = fn
  stopRef.current = opts.stop
  const enabled = opts.enabled ?? true

  useEffect(() => {
    if (!enabled) return
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    setLoading(true)

    const tick = async () => {
      let done = false
      try {
        const v = await fnRef.current()
        if (cancelled) return
        setData(v)
        setError(null)
        setOffline(false)
        done = stopRef.current?.(v) ?? false
      } catch (e) {
        if (cancelled) return
        if (e instanceof NetworkError) setOffline(true)
        else if (e instanceof ApiError) {
          setError(e)
          setOffline(false)
          if (e.status === 404) done = true
        } else setOffline(true)
      }
      if (cancelled) return
      setLoading(false)
      if (!done) timer = setTimeout(tick, opts.interval)
    }
    void tick()
    return () => {
      cancelled = true
      if (timer) clearTimeout(timer)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, nonce, opts.interval, ...opts.deps])

  const reload = useCallback(() => setNonce((n) => n + 1), [])
  return { data, error, offline, loading, reload }
}

/** Состояние, которое переживает перезагрузку страницы. */
export function usePersistentState<T>(key: string, initial: T | (() => T)) {
  const [v, setV] = useState<T>(() => {
    try {
      const raw = localStorage.getItem(key)
      if (raw) return JSON.parse(raw) as T
    } catch {
      /* ignore */
    }
    return typeof initial === 'function' ? (initial as () => T)() : initial
  })
  useEffect(() => {
    try {
      localStorage.setItem(key, JSON.stringify(v))
    } catch {
      /* ignore */
    }
  }, [key, v])
  return [v, setV] as const
}
