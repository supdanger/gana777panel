import { useEffect, useState } from 'react';
import { Disc, RefreshCw } from 'lucide-react';
import { useAdminRefreshVersion } from './admin-refresh';
import { money, supabase } from './lib';

type Status = 'ready' | 'cooldown' | 'waiting_load' | 'progress' | 'off';
type Summary = Record<Status | 'activated' | 'played' | 'spins' | 'credited_players' | 'credited_count' | 'credited_amount', number>;
type Player = {
  user_id: string; user_name: string; approved: number; status: Status; activated: boolean;
  goal_at: string | null; last_load_at: string | null; last_load_approved_at: string | null;
  last_load_status: string | null; last_spin_at: string | null; next_spin_at: string | null;
  qualifying_load_at?: string | null; load_from?: string | null; spin_count: number; prizes_won: number;
};
type Overview = { week_start: string; as_of: string; enabled: boolean; summary: Summary; total: number; players: Player[] };
const statuses: { key: Status; name: string; color: string }[] = [
  { key: 'ready', name: 'Disponibles ahora', color: '#45caa0' },
  { key: 'cooldown', name: 'En enfriamiento', color: '#ab8aff' },
  { key: 'waiting_load', name: 'Pendientes de carga', color: '#e8b44f' },
  { key: 'progress', name: 'En progreso', color: '#6fa9e9' },
  { key: 'off', name: 'Ruleta no disponible', color: '#9894ab' },
];
const dateFormat = new Intl.DateTimeFormat('es-PY', { timeZone: 'America/Asuncion', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
const date = (value: string | null) => value ? dateFormat.format(new Date(value)) : '—';
const counts = new Intl.NumberFormat('es-PY');
const emptySummary: Summary = { ready: 0, cooldown: 0, waiting_load: 0, progress: 0, off: 0, activated: 0, played: 0, spins: 0, credited_players: 0, credited_count: 0, credited_amount: 0 };

function spinReason(player: Player) {
  if (player.qualifying_load_at === undefined) return 'Detalle pendiente de actualización.';
  if (player.status === 'off') return 'La ruleta está apagada o sin premios.';
  if (player.status === 'progress') return `Faltan ${money(150000 - player.approved)} para alcanzar la meta semanal.`;
  if (!player.last_spin_at) return `Primer giro habilitado al alcanzar la meta el ${date(player.goal_at)}.`;
  const reason = player.qualifying_load_at
    ? `La carga aprobada del ${date(player.qualifying_load_at)} cuenta si girás dentro de las 12 horas desde esa carga.`
    : `Se necesita una carga aprobada hecha desde el ${date(player.load_from ?? null)}, dentro de las 12 horas previas al giro.`;
  return player.next_spin_at ? `${reason} La espera entre giros termina el ${date(player.next_spin_at)}.` : reason;
}

export function AdminWheelOverview({ demo }: { demo: boolean }) {
  const refreshVersion = useAdminRefreshVersion('home');
  const [overview, setOverview] = useState<Overview | null>(null);
  const [loading, setLoading] = useState(!demo);
  const [error, setError] = useState('');
  const [page, setPage] = useState(0);
  const [status, setStatus] = useState<Status | 'all'>('all');
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    const timer = window.setTimeout(() => { setQuery(search.trim()); setPage(0); }, 350);
    return () => window.clearTimeout(timer);
  }, [search]);
  useEffect(() => {
    if (demo || !supabase) return;
    let active = true;
    let version = 0;
    const db = supabase;
    const load = async () => {
      const current = ++version;
      const { data, error: failure } = await db.rpc('admin_wheel_overview', { p_page: page, p_status: status, p_search: query });
      if (!active || version !== current) return;
      if (failure) { setOverview(null); setError('No pudimos consultar las estadísticas de la ruleta.'); }
      else { setOverview(data as Overview); setError(''); }
      setLoading(false);
    };
    setLoading(true);
    void load();
    return () => { active = false; };
  }, [demo, refreshVersion, page, status, query, refresh]);
  const summary = overview?.summary ?? emptySummary;
  const total = statuses.reduce((sum, item) => sum + summary[item.key], 0);
  const metrics = [
    { label: 'Habilitados esta semana', value: counts.format(summary.activated) },
    { label: 'Disponibles ahora', value: counts.format(summary.ready) },
    { label: 'Usuarios que ya giraron', value: counts.format(summary.played) },
    { label: 'Giros realizados', value: counts.format(summary.spins) },
    { label: 'Usuarios con premios acreditados', value: counts.format(summary.credited_players) },
    { label: 'Premios acreditados', value: counts.format(summary.credited_count) },
    { label: 'Monto acreditado', value: money(summary.credited_amount) },
  ];
  return <section className="admin-wheel-overview" aria-labelledby="admin-wheel-overview-title">
    <header className="admin-wheel-overview-heading"><div><h2 id="admin-wheel-overview-title"><Disc size={22} /> Ruleta semanal</h2><p>{overview ? `Desde ${date(overview.week_start)} · Actualizado ${date(overview.as_of)}` : 'Estado de participación y premios'}{overview && !overview.enabled ? ' · Ruleta no disponible' : ''}</p></div><button type="button" onClick={() => setRefresh(value => value + 1)} disabled={demo || loading}><RefreshCw size={16} /> Actualizar</button></header>
    {error ? <p role="alert" className="alert error">{error}</p> : loading && !overview ? <p role="status">Cargando estadísticas…</p> : <>
      <div className="admin-wheel-metrics">{metrics.map(metric => <div key={metric.label}><span>{metric.label}</span><strong>{metric.value}</strong></div>)}</div>
      <div className="admin-wheel-chart" aria-label="Distribución de jugadores por estado">
        {statuses.filter(item => item.key !== 'off' || summary.off > 0).map(item => <button type="button" className={status === item.key ? 'active' : ''} key={item.key} onClick={() => { setStatus(status === item.key ? 'all' : item.key); setPage(0); }} aria-pressed={status === item.key}><span>{item.name}</span><span className="admin-wheel-bar"><span style={{ width: `${total ? summary[item.key] / total * 100 : 0}%`, background: item.color }} /></span><strong>{counts.format(summary[item.key])}</strong></button>)}
      </div>
      <div className="admin-wheel-filters"><label>Buscar jugador<input value={search} onChange={event => setSearch(event.target.value)} placeholder="Usuario" maxLength={80} /></label><label>Estado<select value={status} onChange={event => { setStatus(event.target.value as Status | 'all'); setPage(0); }}><option value="all">Todos</option>{statuses.map(item => <option key={item.key} value={item.key}>{item.name}</option>)}</select></label></div>
      <div className="admin-wheel-table-wrap"><table className="admin-wheel-table"><thead><tr><th>Jugador / estado</th><th>Motivo del próximo giro</th><th>Cargas semanales</th><th>Última carga</th><th>Meta alcanzada</th><th>Último giro</th><th>Fin de espera</th><th>Giros / premios</th></tr></thead><tbody>{overview?.players.map(player => <tr key={player.user_id}><td><strong>{player.user_name}</strong><small style={{color: statuses.find(item => item.key === player.status)?.color}}>{statuses.find(item => item.key === player.status)?.name}</small></td><td>{spinReason(player)}</td><td>{money(player.approved)}</td><td>{date(player.last_load_at)}<small>{player.last_load_status === 'approved' ? `Aprobada ${date(player.last_load_approved_at)}` : player.last_load_status === 'pending' ? 'Pendiente' : player.last_load_status === 'rejected' ? 'Rechazada' : '—'}</small><small>Última válida para este giro · {date(player.qualifying_load_at ?? null)}</small></td><td>{date(player.goal_at)}</td><td>{date(player.last_spin_at)}</td><td>{date(player.next_spin_at)}</td><td>{player.spin_count} · {money(player.prizes_won)}</td></tr>)}</tbody></table>{!overview?.players.length && <p className="deposit-leaderboard-empty">{demo ? 'Vista previa sin actividad real.' : 'No hay jugadores para este filtro.'}</p>}</div>
      <footer className="admin-wheel-pagination"><span>{counts.format(overview?.total ?? 0)} jugadores</span><button type="button" onClick={() => setPage(value => value - 1)} disabled={page === 0 || loading}>Anterior</button><span>Página {page + 1}</span><button type="button" onClick={() => setPage(value => value + 1)} disabled={loading || (page + 1) * 20 >= (overview?.total ?? 0)}>Siguiente</button></footer>
    </>}
  </section>;
}
