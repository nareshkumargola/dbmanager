// The small line under a connection Overview card: how the number changed since a saved
// point in its history (from GET /connections/:id/stats → stats.trends).
//   kind 'percent' → "↑ 12% vs last week"   kind 'count' → "↓ 2 vs last hour"

const whenLabel = (ageHours) => {
  if (ageHours < 1.5) return 'last hour';
  if (ageHours < 20) return `${Math.round(ageHours)} hours ago`;
  const days = Math.round(ageHours / 24);
  if (days >= 6 && days <= 8) return 'last week';
  return days <= 1 ? 'yesterday' : `${days} days ago`;
};

const toNumber = (value) => {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
};

export default function OverviewTrend({ current, base, kind = 'count', format = (value) => String(value), loading = false }) {
  const now = toNumber(current);
  const then = toNumber(base?.value);

  if (loading) return <p className="cd-trend is-muted">Checking history...</p>;
  if (now === null) return <p className="cd-trend is-muted">Not available for this database</p>;
  if (then === null) return <p className="cd-trend is-muted">No earlier data yet</p>;

  const when = whenLabel(base.ageHours ?? 0);
  const diff = Math.round((now - then) * 100) / 100;
  if (diff === 0) return <p className="cd-trend is-same">No change since {when}</p>;

  let amount;
  if (kind === 'percent' && then > 0) {
    const percent = Math.abs((diff / then) * 100);
    amount = percent < 1 ? '<1%' : `${Math.round(percent)}%`;
  } else {
    amount = format(Math.abs(diff));
  }
  const up = diff > 0;
  return (
    <p className={`cd-trend ${up ? 'is-up' : 'is-down'}`} title={`${format(then)} then, ${format(now)} now`}>
      <span className="cd-trend-badge">{up ? '↑' : '↓'} {amount}</span>
      <span className="cd-trend-when">vs {when}</span>
    </p>
  );
}
