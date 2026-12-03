import { useEffect, useRef, useState } from 'react'
import {
  ApiError,
  isFinal,
  supplierOf,
  type Api,
  type Reservation,
  type Trip,
  type TripEvent,
  type TripStep,
} from '../api/types'
import { STEP_LABEL, STEP_STATUS, TRIP_STATUS, describeEvent, reasonText, stepDetails, timeOf } from './format'
import { usePoll } from './hooks'
import { Alert, Arrow, Check, Clock, Copy, STEP_ICON, Undo, X } from './icons'

interface Snapshot {
  trip: Trip
  events: TripEvent[]
}

export function TripView({ api, tripId }: { api: Api; tripId: string }) {
  const poll = usePoll<Snapshot>(
    async () => {
      const [trip, events] = await Promise.all([api.getTrip(tripId), api.getEvents(tripId)])
      return { trip, events }
    },
    {
      interval: 1000,
      deps: [api, tripId],
      // опрос останавливается на итоговом статусе, когда в журнале уже есть итоговая запись
      stop: ({ trip, events }) => isFinal(trip.status) && events.at(-1)?.event === trip.status,
    },
  )
  const [actionError, setActionError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    setActionError(null)
  }, [tripId])

  if (poll.error?.status === 404) {
    return (
      <section className="card empty">
        <h2>Заказ не найден</h2>
        <p className="muted">Возможно, бэкенд перезапускался и потерял заказ, или ссылка устарела.</p>
      </section>
    )
  }
  if (!poll.data) {
    return (
      <section className="card empty">
        {poll.offline ? <p className="muted">Нет связи с API. Пробуем снова…</p> : <p className="muted">Загружаем заказ…</p>}
      </section>
    )
  }

  const { trip, events } = poll.data
  const st = TRIP_STATUS[trip.status]
  const done = trip.steps.filter((s) => s.status === 'CONFIRMED').length
  const compensating = trip.status === 'COMPENSATING' || trip.status === 'CANCELLED' || trip.status === 'FAILED'
  const failedStep = trip.steps.find((s) => s.status === 'FAILED' && s.lastError !== 'cancel ERROR 500')
  const canCancel = ['NEW', 'IN_PROGRESS', 'CONFIRMED'].includes(trip.status)

  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true)
    setActionError(null)
    try {
      await fn()
      poll.reload() // опрос мог остановиться на итоговом статусе — запускаем снова
    } catch (e) {
      setActionError(e instanceof ApiError ? `${e.status}: ${e.detail}` : 'Нет связи с API, попробуйте ещё раз')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="trip">
      {poll.offline && (
        <div className="banner warn" role="status">
          <Alert size={18} />
          <span>Нет ответа от API. Заказ не потерян: бэкенд продолжит его после восстановления, мы продолжаем опрашивать.</span>
        </div>
      )}

      <section className={`card hero tone-${st.tone}`}>
        <div className="hero-top">
          <div>
            <div className="eyebrow">Заказ</div>
            <button type="button" className="id-btn" title="Скопировать tripId" onClick={() => navigator.clipboard?.writeText(trip.tripId)}>
              <code>{trip.tripId.slice(0, 8)}</code>
              <Copy size={14} />
            </button>
          </div>
          <div className={`status-pill tone-${st.tone}`} data-testid="trip-status">
            {st.tone === 'busy' || trip.status === 'COMPENSATING' ? <span className="spinner" /> : null}
            {st.label}
          </div>
        </div>
        <div className="hero-status">
          <span className="mono-status">{trip.status}</span>
          <span className="muted">{st.hint}</span>
        </div>
        <div className="progress" aria-label={`Подтверждено ${done} из ${trip.steps.length}`}>
          {trip.steps.map((s) => (
            <span key={s.type} className={`seg tone-${STEP_STATUS[s.status].tone}${s.status === 'BOOKING' || s.status === 'CANCELLING' ? ' pulse' : ''}`} />
          ))}
        </div>

        {compensating && (failedStep || trip.cancelRequested) && (
          <div className="banner comp">
            <Undo size={18} />
            <span>
              {trip.cancelRequested && !failedStep ? (
                <>Отмена по запросу клиента → снимаем сделанные брони</>
              ) : (
                <>
                  {STEP_LABEL[failedStep!.type]}: {reasonText(failedStep!.lastError) || 'отказ'} → снимаем уже сделанные брони
                </>
              )}
            </span>
          </div>
        )}

        <div className="actions">
          {canCancel && (
            <button className="btn danger" disabled={busy} onClick={() => void act(() => api.cancelTrip(trip.tripId))}>
              <X size={16} /> Отменить поездку
            </button>
          )}
          {trip.status === 'FAILED' && (
            <button className="btn primary" disabled={busy} onClick={() => void act(() => api.retryCompensation(trip.tripId))}>
              <Undo size={16} /> Повторить отмену
            </button>
          )}
          {trip.cancelRequested && !isFinal(trip.status) && <span className="muted small-text">Отмена принята, ждём окончания текущего шага</span>}
        </div>
        {trip.status === 'FAILED' && <p className="muted small-text">Сначала устраните причину (в демо: «Сбросить сбои» в панели показа), затем повторите отмену.</p>}
        {actionError && <p className="error-box" role="alert">{actionError}</p>}
      </section>

      <section className="card steps">
        <h3>Позиции заказа</h3>
        <ol className="timeline">
          {trip.steps.map((s) => (
            <StepRow key={s.type} step={s} />
          ))}
        </ol>
      </section>

      <Proof api={api} trip={trip} />
      <Journal events={events} trip={trip} />
    </div>
  )
}

function StepRow({ step }: { step: TripStep }) {
  const info = STEP_STATUS[step.status]
  const Icon = STEP_ICON[step.type]
  const active = step.status === 'BOOKING' || step.status === 'CANCELLING' || step.status === 'UNKNOWN'
  return (
    <li className={`step tone-${info.tone} s-${step.status}`}>
      <div className={'step-icon' + (active ? ' pulse' : '')}>
        {step.status === 'CONFIRMED' ? <Check size={18} /> : step.status === 'FAILED' ? <X size={18} /> : step.status === 'CANCELLED' ? <Undo size={18} /> : step.status === 'UNKNOWN' ? <Clock size={18} /> : <Icon size={18} />}
      </div>
      <div className="step-body">
        <div className="step-head">
          <b>{STEP_LABEL[step.type]}</b>
          <span className={`badge tone-${info.tone}`}>
            {active && <span className="spinner small" />}
            {info.label}
          </span>
        </div>
        <div className="muted">{stepDetails(step)}</div>
        <div className="step-meta">
          {step.bookingRef && <code className="ref">{step.bookingRef}</code>}
          {step.note && (
            <span className={step.note.startsWith('замена') ? 'tag swap' : 'tag'}>
              {step.note.startsWith('замена') && <Arrow size={12} />} {step.note.replace('->', '→')}
            </span>
          )}
          {step.attempts > 1 && <span className="tag">попыток: {step.attempts}</span>}
          {step.lastError && <span className="tag err">сбой: {reasonText(step.lastError)}</span>}
        </div>
      </div>
    </li>
  )
}

function Proof({ api, trip }: { api: Api; trip: Trip }) {
  const poll = usePoll<Record<string, Reservation[]>>(
    async () => {
      const r = await api.getReservations()
      const out: Record<string, Reservation[]> = {}
      for (const [k, v] of Object.entries(r)) out[k] = v.items.filter((i) => i.tripId === trip.tripId)
      return out
    },
    { interval: 2000, deps: [api, trip.tripId, trip.updatedAt] },
  )
  if (!poll.data) return null
  const rows = trip.steps.map((s) => {
    const items = poll.data![s.type] ?? []
    const live = items.filter((i) => i.status === 'CONFIRMED' || i.status === 'PENDING')
    return { s, items, live }
  })
  const dup = rows.some((r) => r.live.length > 1)
  return (
    <section className="card proof">
      <div className="proof-head">
        <h3>Брони у поставщиков</h3>
        <span className={'badge ' + (dup ? 'tone-bad' : 'tone-ok')}>{dup ? 'Есть дубли!' : 'Дублей нет'}</span>
      </div>
      <div className="proof-grid">
        {rows.map(({ s, items, live }) => {
          const Icon = STEP_ICON[s.type]
          return (
            <div key={s.type} className="proof-cell" data-supplier={supplierOf(s.type)}>
              <div className="proof-title">
                <Icon size={16} /> {STEP_LABEL[s.type]}
              </div>
              <div className="proof-count">{live.length}</div>
              <div className="muted small-text">активных броней</div>
              <ul>
                {items.map((i) => (
                  <li key={i.requestId} title={i.requestId}>
                    <code>{i.bookingRef ?? '—'}</code> <span className={'dot-' + i.status}>{resStatus(i)}</span>
                  </li>
                ))}
                {items.length === 0 && <li className="muted">нет</li>}
              </ul>
            </div>
          )
        })}
      </div>
    </section>
  )
}

const resStatus = (r: Reservation) =>
  r.status === 'CONFIRMED' ? 'подтверждена' : r.status === 'CANCELLED' ? 'отменена' : r.status === 'REJECTED' ? 'отказ' : r.status === 'PENDING' ? 'в обработке' : r.status

function Journal({ events, trip }: { events: TripEvent[]; trip: Trip }) {
  const end = useRef<HTMLLIElement>(null)
  useEffect(() => {
    end.current?.scrollIntoView({ block: 'nearest' })
  }, [events.length])
  const waiting = trip.steps.find((s) => s.status === 'BOOKING' || s.status === 'CANCELLING')
  return (
    <section className="card journal">
      <h3>Журнал заказа</h3>
      <ul className="log">
        {events.map((e, i) => {
          const v = describeEvent(e)
          return (
            <li key={i} className={`tone-${v.tone}`}>
              <span className="t">{timeOf(e.at)}</span>
              <span className="dot" />
              <span className="txt">
                {e.step && <span className="tag">{STEP_LABEL[e.step]}</span>} <b>{v.title}</b>
                {v.text && <span> — {v.text}</span>}
              </span>
            </li>
          )
        })}
        {waiting && !isFinal(trip.status) && (
          <li className="tone-busy">
            <span className="t" />
            <span className="spinner small" />
            <span className="txt muted">ждём ответ поставщика ({STEP_LABEL[waiting.type].toLowerCase()})…</span>
          </li>
        )}
        <li ref={end} className="end" />
      </ul>
    </section>
  )
}
