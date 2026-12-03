import { HttpApi } from './http'
import { MockApi } from '../mock/server'
import type { Api } from './types'

export interface Settings {
  mode: 'http' | 'mock'
  url: string
}

const KEY = 't-travel:settings'
const DEFAULT_URL = import.meta.env.VITE_API_URL ?? 'http://localhost:8000/api/v1'

export function loadSettings(): Settings {
  const fallback: Settings = { mode: import.meta.env.VITE_USE_MOCK === 'true' ? 'mock' : 'http', url: DEFAULT_URL }
  try {
    const q = new URLSearchParams(location.search)
    if (q.get('mock') === '1') return { ...fallback, mode: 'mock' }
    if (q.get('api')) return { mode: 'http', url: q.get('api')! }
    const raw = localStorage.getItem(KEY)
    if (raw) return { ...fallback, ...JSON.parse(raw) }
  } catch {
    /* localStorage недоступен */
  }
  return fallback
}

export function saveSettings(s: Settings) {
  try {
    localStorage.setItem(KEY, JSON.stringify(s))
  } catch {
    /* ignore */
  }
}

export function createApi(s: Settings): Api {
  if (s.mode === 'mock') {
    let storage: Storage | null = null
    try {
      storage = localStorage
    } catch {
      /* ignore */
    }
    return new MockApi({ storage })
  }
  return new HttpApi(s.url)
}
