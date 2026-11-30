// Page buttons for a connection list. Its styles are the .cx-row-pager rules in Connections.css.
// With pageSizeOptions and onPageSizeChange it also shows a "Rows per page" choice:
// next to the count (sizePlacement "start") or in the middle of the bar ("center").

// First, last and the pages around the current one; gaps become "…"
const pageItems = (page, pageCount) => {
  if (pageCount <= 7) return Array.from({ length: pageCount }, (_, i) => i + 1);
  const items = [1];
  const start = Math.max(2, page - 1);
  const end = Math.min(pageCount - 1, page + 1);
  if (start > 2) items.push('gap-start');
  for (let n = start; n <= end; n += 1) items.push(n);
  if (end < pageCount - 1) items.push('gap-end');
  items.push(pageCount);
  return items;
};

/** The "Rows per page" select on its own, for a toolbar above a list. */
export function RowsPerPage({ value, options, onChange, label = 'Rows per page', className = '' }) {
  return (
    <label className={`cx-row-pager-size ${className}`}>
      <span>{label}</span>
      <select value={value} onChange={(e) => onChange(Number(e.target.value))} aria-label={label}>
        {options.map((n) => <option key={n} value={n}>{n}</option>)}
      </select>
    </label>
  );
}

export default function ConnectionPager({
  page, pageCount, firstIndex, shownCount, total, onPageChange,
  pageSize, pageSizeOptions, onPageSizeChange, sizeLabel, sizePlacement = 'start',
}) {
  const sizeControl = pageSizeOptions && onPageSizeChange
    ? <RowsPerPage value={pageSize} options={pageSizeOptions} onChange={onPageSizeChange} label={sizeLabel} />
    : null;
  const centered = sizeControl && sizePlacement === 'center';
  return (
    <div className={`cx-row-pager ${centered ? 'is-centered' : ''}`}>
      <div className="cx-row-pager-info">
        <span>Showing {total ? firstIndex + 1 : 0} to {firstIndex + shownCount} of {total} connections</span>
        {!centered && sizeControl}
      </div>
      {centered && <div className="cx-row-pager-middle">{sizeControl}</div>}
      <nav aria-label="Connection pages">
        <button type="button" disabled={page === 1} onClick={() => onPageChange(page - 1)} aria-label="Previous page">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m15 6-6 6 6 6" /></svg>
        </button>
        {pageItems(page, pageCount).map((item) => (typeof item === 'number' ? (
          <button
            key={item}
            type="button"
            className={item === page ? 'is-active' : ''}
            aria-current={item === page ? 'page' : undefined}
            onClick={() => onPageChange(item)}
          >
            {item}
          </button>
        ) : (
          <span key={item} className="cx-row-pager-gap" aria-hidden="true">…</span>
        )))}
        <button type="button" disabled={page === pageCount} onClick={() => onPageChange(page + 1)} aria-label="Next page">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9 6 6 6-6 6" /></svg>
        </button>
      </nav>
    </div>
  );
}
