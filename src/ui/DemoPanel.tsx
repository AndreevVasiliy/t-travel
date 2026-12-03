import { useState } from 'react'
import { ApiError, FAULT_MODES, SUPPLIERS, type Api, type FaultMode, type Faults, type Supplier } from '../api/types'
import { loadSettings, saveSettings, type Settings } from '../api'
import { usePoll } from './hooks'
import { Play, X } from './icons'
import { SCENARIOS } from './scenarios'

const SUPPLIER_LABEL: Record<Supplier, string> = { FLIGHT: 'Авиакомпания', HOTEL: 'Гостиница', INSURANCE: 'Страховая', TRANSFER: 'Трансфер' }
const MODE_HINT: Record<FaultMode, string> = {
  ok: 'без сбоя',
  reject: 'отказ (нет мест)',
  timeout: 'бронь есть, ответ потерян',
  error500: 'ошибка 500, брони нет',
  ambiguous: '«в обработке», позже подтвердит',
  slow: 'подтверждает через 2 с',
  cancel_error: 'отмена брони падает',
}

export function DemoPanel({ api, open, onClose, onOpenTrip }: { api: Api; open: boolean; onClose: () => void; onOpenTrip: (id: string) => void }) {
  const [running, setRunning] = useState<number | null>(null)
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null)
  const faults = usePoll<Faults>(() => api.getFaults(), { interval: 2000, deps: [api], enabled: open })
  const [form, setForm] = useState<{ supplier: Supplier; mode: FaultMode; count: number }>({ supplier: 'HOTEL', mode: 'reject', count: 1 })
  const [settings, setSettings] = useState<Settings>(loadSettings)

  const run = async (id: number) => {
    const sc = SCENARIOS.find((s) => s.id === id)!
    setRunning(id)
    setMessage(null)
    try {
      const note = await sc.run(api, { openTrip: onOpenTrip })
      setMessage({ ok: true, text: note ?? `Сценарий ${id} запущен` })
      faults.reload()
    } catch (e) {
      setMessage({ ok: false, text: e instanceof ApiError ? `${e.status}: ${e.detail}` : 'Не удалось выполнить: нет связи с API' })
    } finally {
      setRunning(null)
    }
  }

  const call = async (fn: () => Promise<unknown>, ok: string) => {
    try {
      await fn()
      setMessage({ ok: true, text: ok })
      faults.reload()
    } catch (e) {
      setMessage({ ok: false, text: e instanceof ApiError ? `${e.status}: ${e.detail}` : 'Нет связи с API' })
    }
  }

  const applySettings = (s: Settings) => {
    saveSettings(s)
    location.reload()
  }

  return (
    <aside className={'drawer' + (open ? ' open' : '')} aria-hidden={!open} aria-label="Панель показа">
      <div className="drawer-head">
        <h2>Панель показа</h2>
        <button className="icon-btn" onClick={onClose} aria-label="Закрыть">
          <X size={18} />
        </button>
      </div>
      <p className="muted small-text">Только для демонстрации. В настоящем продукте этих кнопок не будет.</p>

      {message && (
        <p className={message.ok ? 'ok-box' : 'error-box'} role="status">
          {message.text}
        </p>
      )}

      <h3>Сценарии</h3>
      <ol className="scenarios">
        {SCENARIOS.map((s) => (
          <li key={s.id}>
            <div className="sc-num">{s.id}</div>
            <div className="sc-body">
              <b>{s.title}</b>
              <div className="muted">{s.what}</div>
              <div className="sc-show">{s.show}</div>
            </div>
            <button className="btn primary small" disabled={running !== null} onClick={() => void run(s.id)} aria-label={`Запустить сценарий ${s.id}`}>
              {running === s.id ? <span className="spinner small" /> : <Play size={14} />}
            </button>
          </li>
        ))}
      </ol>

      <h3>Сбои поставщиков</h3>
      <p className="muted small-text">Включаются до создания заказа и срабатывают на ближайших вызовах.</p>
      <table className="faults">
        <tbody>
          {SUPPLIERS.map((s) => {
            const f = faults.data?.[s.toLowerCase() as Lowercase<Supplier>]
            return (
              <tr key={s}>
                <td>{SUPPLIER_LABEL[s]}</td>
                <td>
                  {f && f.mode !== 'ok' ? (
                    <span className="badge tone-warn">
                      {f.mode} × {f.count === -1 ? '∞' : f.count}
                    </span>
                  ) : (
                    <span className="badge tone-ok">ok</span>
                  )}
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
      <div className="fault-form">
        <select value={form.supplier} onChange={(e) => setForm({ ...form, supplier: e.target.value as Supplier })} aria-label="Поставщик">
          {SUPPLIERS.map((s) => (
            <option key={s} value={s}>
              {SUPPLIER_LABEL[s]}
            </option>
          ))}
        </select>
        <select value={form.mode} onChange={(e) => setForm({ ...form, mode: e.target.value as FaultMode })} aria-label="Режим сбоя">
          {FAULT_MODES.map((m) => (
            <option key={m} value={m}>
              {m} — {MODE_HINT[m]}
            </option>
          ))}
        </select>
        <input type="number" min={-1} value={form.count} onChange={(e) => setForm({ ...form, count: +e.target.value })} aria-label="Сколько вызовов (−1 — пока не выключат)" title="Сколько вызовов; −1 — пока не выключат" />
        <button className="btn ghost small" onClick={() => void call(() => api.setFault(form.supplier, form.mode, form.count), 'Сбой включён')}>
          Включить
        </button>
      </div>
      <div className="row-btns">
        <button className="btn ghost" onClick={() => void call(() => api.resetFaults(), 'Все сбои выключены')}>
          Сбросить сбои
        </button>
        {api.crashOrchestrator && (
          <button className="btn ghost danger-text" onClick={() => void call(() => api.crashOrchestrator!(), 'Оркестратор упал и поднимается заново')}>
            Уронить оркестратор
          </button>
        )}
      </div>
      {!api.crashOrchestrator && <p className="muted small-text">На реальном бэке оркестратор роняют командой: <code>docker compose kill orchestrator</code>, затем <code>docker compose start orchestrator</code>.</p>}

      <h3>Подключение</h3>
      <div className="conn">
        <label className="radio">
          <input type="radio" checked={settings.mode === 'http'} onChange={() => setSettings({ ...settings, mode: 'http' })} />
          Реальный бэкенд
        </label>
        <input value={settings.url} onChange={(e) => setSettings({ ...settings, url: e.target.value })} disabled={settings.mode !== 'http'} aria-label="Адрес API" />
        <label className="radio">
          <input type="radio" checked={settings.mode === 'mock'} onChange={() => setSettings({ ...settings, mode: 'mock' })} />
          Имитатор в браузере (запасной вариант)
        </label>
        <button className="btn ghost" onClick={() => applySettings(settings)}>
          Применить и перезагрузить
        </button>
      </div>
    </aside>
  )
}
