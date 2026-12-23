import { useEffect, useRef, useState } from 'react';
import { findText, replaceAllLiteral } from '../utils/queryEditorTools';

export default function SqlFindReplace({ query, setQuery, textareaRef }) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [replacement, setReplacement] = useState('');
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [status, setStatus] = useState('');
  const searchRef = useRef(null);

  useEffect(() => {
    if (open) searchRef.current?.focus();
  }, [open]);

  const findMatch = (direction = 'next') => {
    if (!search) {
      setStatus('Enter text to find.');
      return -1;
    }

    const editor = textareaRef.current;
    const value = editor?.value ?? query;
    const from = direction === 'previous'
      ? Math.max(0, (editor?.selectionStart ?? value.length) - search.length - 1)
      : (editor?.selectionEnd ?? 0);
    const index = findText(value, search, from, direction, caseSensitive);
    if (index === -1) {
      setStatus('No matches found.');
      return -1;
    }

    editor?.focus();
    editor?.setSelectionRange(index, index + search.length);
    setStatus(`Found at position ${index + 1}.`);
    return index;
  };

  const replaceCurrent = () => {
    const editor = textareaRef.current;
    const value = editor?.value ?? query;
    const selectionStart = editor?.selectionStart ?? 0;
    const selectionEnd = editor?.selectionEnd ?? selectionStart;
    const selectedText = value.slice(selectionStart, selectionEnd);
    const matchesSelection = selectedText.length === search.length &&
      (caseSensitive ? selectedText === search : selectedText.toLowerCase() === search.toLowerCase());
    const index = matchesSelection ? selectionStart : findMatch('next');
    if (index === -1 || !search) return;

    const updated = value.slice(0, index) + replacement + value.slice(index + search.length);
    setQuery(updated);
    setStatus('Replaced one match.');
    requestAnimationFrame(() => {
      editor?.focus();
      editor?.setSelectionRange(index, index + replacement.length);
    });
  };

  const replaceAll = () => {
    const { text, count } = replaceAllLiteral(
      textareaRef.current?.value ?? query,
      search,
      replacement,
      caseSensitive
    );
    if (count) setQuery(text);
    setStatus(count ? `Replaced ${count} match${count === 1 ? '' : 'es'}.` : 'No matches found.');
  };

  return (
    <div className="relative">
      <button
        type="button"
        onClick={() => setOpen(previous => !previous)}
        aria-expanded={open}
        title="Find and replace text in the query"
        className="cd-qe-tool"
      >
        Replace
      </button>
      {open && (
        <div className="absolute right-0 top-full z-[70] mt-2 w-80 max-w-[calc(100vw-2rem)] rounded-xl border border-slate-200 bg-white p-3 text-slate-700 shadow-xl dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200">
          <div className="mb-2 flex items-center justify-between">
            <strong className="text-xs">Find &amp; Replace</strong>
            <button type="button" onClick={() => setOpen(false)} aria-label="Close find and replace" className="rounded px-2 py-1 text-xs hover:bg-slate-100 dark:hover:bg-slate-800">Close</button>
          </div>
          <input
            ref={searchRef}
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                findMatch(event.shiftKey ? 'previous' : 'next');
              } else if (event.key === 'Escape') {
                setOpen(false);
              }
            }}
            placeholder="Find"
            aria-label="Find text"
            className="mb-2 w-full rounded-md border border-slate-300 bg-white px-2.5 py-2 text-xs outline-none focus:border-teal-600 dark:border-slate-600 dark:bg-slate-800"
          />
          <input
            value={replacement}
            onChange={(event) => setReplacement(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                replaceCurrent();
              } else if (event.key === 'Escape') {
                setOpen(false);
              }
            }}
            placeholder="Replace with"
            aria-label="Replace with"
            className="mb-2 w-full rounded-md border border-slate-300 bg-white px-2.5 py-2 text-xs outline-none focus:border-teal-600 dark:border-slate-600 dark:bg-slate-800"
          />
          <label className="mb-2 flex items-center gap-2 text-xs">
            <input type="checkbox" checked={caseSensitive} onChange={(event) => setCaseSensitive(event.target.checked)} />
            Match case
          </label>
          <div className="flex flex-wrap gap-1.5">
            <button type="button" onClick={() => findMatch('previous')} className="rounded-md border border-slate-300 px-2 py-1.5 text-xs hover:bg-slate-50 dark:border-slate-600 dark:hover:bg-slate-800">Previous</button>
            <button type="button" onClick={() => findMatch('next')} className="rounded-md border border-slate-300 px-2 py-1.5 text-xs hover:bg-slate-50 dark:border-slate-600 dark:hover:bg-slate-800">Next</button>
            <button type="button" onClick={replaceCurrent} disabled={!search} className="rounded-md border border-teal-700 bg-teal-700 px-2 py-1.5 text-xs text-white disabled:opacity-50">Replace</button>
            <button type="button" onClick={replaceAll} disabled={!search} className="rounded-md border border-slate-300 px-2 py-1.5 text-xs hover:bg-slate-50 disabled:opacity-50 dark:border-slate-600 dark:hover:bg-slate-800">Replace all</button>
          </div>
          {status && <p className="mt-2 text-[11px]" role="status">{status}</p>}
        </div>
      )}
    </div>
  );
}
