import { useState } from 'react'
import { ApiError, NetworkError, type Api, type StepType, type TripRequest } from '../api/types'
import { HOTEL_NAMES } from './format'
import { usePersistentState } from './hooks'
import { STEP_ICON, Plus, Repeat } from './icons'
import { newKey, presetBody } from './presets'

interface Draft {
  include: Record<StepType, boolean>
  name: string
  email: string
  from: string
  to: string
  date: string
  passengers: number
  city: string
  checkIn: string
  checkOut: string
  hotelId: string
  alts: string[]
  plan: 'basic' | 'standard' | 'premium'
  tFrom: string
  tTo: string
}

function initialDraft(): Draft {
  const p = presetBody(true)
  return {
    include: { flight: true, hotel: true, insurance: true, transfer: true },
    name: p.customer.name,
    email: p.customer.email,
    from: p.flight!.from,
    to: p.flight!.to,
    date: p.flight!.date,
    passengers: 1,
    city: p.hotel!.city,
    checkIn: p.hotel!.checkIn,
    checkOut: p.hotel!.checkOut,
    hotelId: 'H-101',
    alts: ['H-102'],
    plan: 'basic',
    tFrom: p.transfer!.from,
    tTo: p.transfer!.to,
  }
}

function toBody(d: Draft): TripRequest {
  const b: TripRequest = { customer: { name: d.name.trim(), email: d.email.trim() } }
  if (d.include.flight) b.flight = { from: d.from.toUpperCase(), to: d.to.toUpperCase(), date: d.date, passengers: d.passengers }
  if (d.include.hotel) {
    b.hotel = { city: d.city.toUpperCase(), checkIn: d.checkIn, checkOut: d.checkOut, hotelId: d.hotelId }
    const alts = d.alts.filter((a) => a !== d.hotelId)
    if (alts.length) b.hotel.alternativeHotelIds = alts
  }
  if (d.include.insurance) b.insurance = { plan: d.plan }
  if (d.include.transfer) b.transfer = { from: d.tFrom, to: d.tTo }
  return b
}

const COMPONENTS: { type: StepType; label: string }[] = [
  { type: 'flight', label: 'Авиабилет' },
  { type: 'hotel', label: 'Отель' },
  { type: 'insurance', label: 'Страховка' },
  { type: 'transfer', label: 'Трансфер' },
]

interface Sent {
  tripId: string
  duplicate: boolean
  repeats: number
}

export function TripForm({ api, currentTripId, onCreated, onNew }: { api: Api; currentTripId: string | null; onCreated: (id: string) => void; onNew: () => void }) {
  const [draft, setDraft] = usePersistentState<Draft>('t-travel:draft', initialDraft)
  // ключ живёт, пока тело заказа не изменилось: повтор запроса уходит с тем же ключом
  const [key, setKey] = usePersistentState<string>('t-travel:idem-key', newKey)
  const [sent, setSent] = usePersistentState<Sent | null>('t-travel:sent', null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const edit = (patch: Partial<Draft>) => {
    setDraft((d) => ({ ...d, ...patch }))
    if (sent) {
      // изменили заказ — это уже другой заказ, ему нужен новый ключ (иначе бэкенд ответит 409)
      setKey(newKey())
      setSent(null)
    }
  }

  const anyComponent = Object.values(draft.include).some(Boolean)

  const submit = async () => {
    if (busy) return // защита от двойного клика
    setBusy(true)
    setError(null)
    try {
      const r = await api.createTrip(key, toBody(draft))
      setSent((prev) => ({ tripId: r.tripId, duplicate: r.duplicate, repeats: prev && prev.tripId === r.tripId ? prev.repeats + 1 : 0 }))
      onCreated(r.tripId)
    } catch (e) {
      setError(
        e instanceof NetworkError
          ? 'Нет связи с API. Запрос можно безопасно повторить: ключ тот же, второго заказа не будет.'
          : e instanceof ApiError
            ? `${e.status}: ${e.detail}`
            : String(e),
      )
    } finally {
      setBusy(false)
    }
  }

  const reset = () => {
    setKey(newKey())
    setSent(null)
    setError(null)
    onNew()
  }

  const toggleAlt = (id: string) =>
    edit({ alts: draft.alts.includes(id) ? draft.alts.filter((a) => a !== id) : draft.alts.length < 3 ? [...draft.alts, id] : draft.alts })

  return (
    <form
      className="card form"
      onSubmit={(e) => {
        e.preventDefault()
        void submit()
      }}
    >
      <h2>Собрать поездку</h2>

      <div className="chips" role="group" aria-label="Состав поездки">
        {COMPONENTS.map(({ type, label }) => {
          const Icon = STEP_ICON[type]
          const on = draft.include[type]
          return (
            <button
              type="button"
              key={type}
              className={'chip-toggle' + (on ? ' on' : '')}
              aria-pressed={on}
              onClick={() => edit({ include: { ...draft.include, [type]: !on } })}
            >
              <Icon size={18} />
              {label}
            </button>
          )
        })}
      </div>

      <fieldset>
        <legend>Пассажир</legend>
        <label>
          Имя
          <input value={draft.name} onChange={(e) => edit({ name: e.target.value })} required maxLength={200} />
        </label>
        <label>
          E-mail
          <input type="email" value={draft.email} onChange={(e) => edit({ email: e.target.value })} required />
        </label>
      </fieldset>

      {draft.include.flight && (
        <fieldset>
          <legend>Авиабилет</legend>
          <div className="row">
            <label>
              Откуда
              <input value={draft.from} onChange={(e) => edit({ from: e.target.value.toUpperCase() })} maxLength={3} required />
            </label>
            <label>
              Куда
              <input value={draft.to} onChange={(e) => edit({ to: e.target.value.toUpperCase() })} maxLength={3} required />
            </label>
          </div>
          <div className="row">
            <label>
              Дата
              <input type="date" value={draft.date} onChange={(e) => edit({ date: e.target.value })} required />
            </label>
            <label>
              Пассажиров
              <input type="number" min={1} max={9} value={draft.passengers} onChange={(e) => edit({ passengers: Math.min(9, Math.max(1, +e.target.value || 1)) })} />
            </label>
          </div>
        </fieldset>
      )}

      {draft.include.hotel && (
        <fieldset>
          <legend>Отель</legend>
          <div className="row">
            <label>
              Заезд
              <input type="date" value={draft.checkIn} onChange={(e) => edit({ checkIn: e.target.value })} required />
            </label>
            <label>
              Выезд
              <input type="date" value={draft.checkOut} onChange={(e) => edit({ checkOut: e.target.value })} required />
            </label>
          </div>
          <label>
            Основной отель
            <select value={draft.hotelId} onChange={(e) => edit({ hotelId: e.target.value, alts: draft.alts.filter((a) => a !== e.target.value) })}>
              {Object.entries(HOTEL_NAMES).map(([id, name]) => (
                <option key={id} value={id}>
                  {id} · {name}
                </option>
              ))}
            </select>
          </label>
          <div className="field-label">Запасные отели на случай отказа (до 3)</div>
          <div className="chips small">
            {Object.entries(HOTEL_NAMES)
              .filter(([id]) => id !== draft.hotelId)
              .map(([id, name]) => (
                <button type="button" key={id} className={'chip-toggle' + (draft.alts.includes(id) ? ' on' : '')} aria-pressed={draft.alts.includes(id)} onClick={() => toggleAlt(id)}>
                  {id} {name}
                </button>
              ))}
          </div>
          <p className="muted small-text">{draft.alts.length ? 'Если основной откажет — оркестратор подберёт замену.' : 'Запасных нет: при отказе отеля заказ будет отменён.'}</p>
        </fieldset>
      )}

      {draft.include.insurance && (
        <fieldset>
          <legend>Страховка</legend>
          <div className="segmented" role="radiogroup">
            {(['basic', 'standard', 'premium'] as const).map((p) => (
              <button type="button" role="radio" aria-checked={draft.plan === p} key={p} className={draft.plan === p ? 'on' : ''} onClick={() => edit({ plan: p })}>
                {p === 'basic' ? 'Базовый' : p === 'standard' ? 'Стандарт' : 'Премиум'}
              </button>
            ))}
          </div>
        </fieldset>
      )}

      {draft.include.transfer && (
        <fieldset>
          <legend>Трансфер</legend>
          <div className="row">
            <label>
              Откуда
              <input value={draft.tFrom} onChange={(e) => edit({ tFrom: e.target.value })} required />
            </label>
            <label>
              Куда
              <input value={draft.tTo} onChange={(e) => edit({ tTo: e.target.value })} required />
            </label>
          </div>
        </fieldset>
      )}

      {!anyComponent && <p className="error-box">Выберите хотя бы один компонент поездки.</p>}
      {error && <p className="error-box" role="alert">{error}</p>}

      <button type="submit" className="btn primary big" disabled={busy || !anyComponent}>
        {busy ? 'Отправляем…' : sent ? 'Заказать ещё раз (тот же ключ)' : 'Заказать'}
      </button>

      <div className="idem">
        <div className="idem-head">
          <span>Idempotency-Key</span>
          <code title={key}>{key.slice(0, 8)}…{key.slice(-4)}</code>
        </div>
        {sent && sent.tripId === currentTripId ? (
          <>
            <p className={'idem-result' + (sent.duplicate ? ' dup' : '')}>
              {sent.duplicate ? (
                <>
                  <b>duplicate: true</b> — вернулся тот же заказ, второго не создано
                  {sent.repeats >= 1 ? ` (повторов: ${sent.repeats})` : ''}
                </>
              ) : (
                <>Заказ создан. Повтор запроса с этим ключом вернёт его же.</>
              )}
            </p>
            <div className="row-btns">
              <button type="button" className="btn ghost" onClick={() => void submit()} disabled={busy}>
                <Repeat size={16} /> Повторить запрос
              </button>
              <button type="button" className="btn ghost" onClick={reset}>
                <Plus size={16} /> Новый заказ
              </button>
            </div>
          </>
        ) : (
          <p className="muted small-text">Ключ создаётся один раз на заказ. При повторе (обрыв сети, двойной клик) уходит тот же, и бэкенд не создаёт второй заказ.</p>
        )}
      </div>
    </form>
  )
}
