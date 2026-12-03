import type { Api, TripSummary } from '../api/types'
import { TRIP_STATUS, timeOf } from './format'
import { usePoll } from './hooks'

export function OrdersList({ api, current, onOpen }: { api: Api; current: string | null; onOpen: (id: string) => void }) {
  const poll = usePoll<TripSummary[]>(() => api.listTrips(20), { interval: 3000, deps: [api] })
  return (
    <section className="card orders">
      <h2>Последние заказы</h2>
      {!poll.data && <p className="muted">{poll.offline ? 'Нет связи с API…' : 'Загружаем…'}</p>}
      {poll.data?.length === 0 && <p className="muted">Заказов пока нет. Соберите поездку или запустите сценарий в панели показа.</p>}
      <ul className="order-list">
        {poll.data?.map((t) => {
          const st = TRIP_STATUS[t.status]
          return (
            <li key={t.tripId}>
              <button className={'order-row' + (t.tripId === current ? ' current' : '')} onClick={() => onOpen(t.tripId)}>
                <code>{t.tripId.slice(0, 8)}</code>
                <span className="muted">{timeOf(t.createdAt)}</span>
                <span className={`badge tone-${st.tone}`}>{st.label}</span>
              </button>
            </li>
          )
        })}
      </ul>
    </section>
  )
}
