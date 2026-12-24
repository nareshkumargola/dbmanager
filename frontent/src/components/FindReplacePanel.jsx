import { useEffect, useMemo, useRef, useState } from 'react';
import { findTextMatches, replaceAllQueryText } from '../utils/queryResults';

export default function FindReplacePanel({ query, onChange, textareaRef, onClose }) {
  const [findText, setFindText] = useState('');
  const [replaceText, setReplaceText] = useState('');
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [status, setStatus] = useState('');
  const findInputRef = useRef(null);
  const matches = useMemo(
    () => findTextMatches(query, findText, caseSensitive),
    [query, findText, caseSensitive],
  );

  useEffect(() => {
    findInputRef.current?.focus();
  }, []);

  const selectMatch = (match) => {
    const textarea = textareaRef.current;
    if (!textarea || !match) return;
    textarea.focus();
    textarea.setSelectionRange(match.index, match.index + findText.length);
  };

  const findNext = () => {
    if (!findText) {
      setStatus('Enter text to find.');
      return;
    }
    if (matches.length === 0) {
      setStatus('No matches found.');
      return;
    }

    const selectionEnd = textareaRef.current?.selectionEnd || 0;
    const nextIndex = matches.findIndex(match => match.index >= selectionEnd);
    const matchIndex = nextIndex === -1 ? 0 : nextIndex;
    selectMatch(matches[matchIndex]);
    setStatus(`Match ${matchIndex + 1} of ${matches.length}.`);
  };

  const replaceCurrent = () => {
    if (!findText) {
      setStatus('Enter text to find.');
      return;
    }
    if (matches.length === 0) {
      setStatus('No matches found.');
      return;
    }

    const textarea = textareaRef.current;
    const selectionStart = textarea?.selectionStart || 0;
    const selectionEnd = textarea?.selectionEnd || selectionStart;
    const selectedMatch = matches.find(match => (
      match.index === selectionStart && match.index + findText.length === selectionEnd
    ));
    const nextIndex = matches.findIndex(match => match.index >= selectionEnd);
    const match = selectedMatch || matches[nextIndex === -1 ? 0 : nextIndex];
    const value = `${query.slice(0, match.index)}${replaceText}${query.slice(match.index + findText.length)}`;
    const nextMatches = findTextMatches(value, findText, caseSensitive);
    const cursorAfterReplacement = match.index + replaceText.length;
    const nextMatchIndex = nextMatches.findIndex(item => item.index >= cursorAfterReplacement);
    const nextMatch = nextMatches[nextMatchIndex === -1 ? 0 : nextMatchIndex];
    onChange(value);
    setStatus(`Replaced 1 match. ${nextMatches.length} matches remain.`);
    window.setTimeout(() => {
      if (!textarea) return;
      textarea.focus();
      if (nextMatch) {
        textarea.setSelectionRange(nextMatch.index, nextMatch.index + findText.length);
      } else {
        textarea.setSelectionRange(cursorAfterReplacement, cursorAfterReplacement);
      }
    }, 0);
  };

  const replaceAll = () => {
    if (!findText) {
      setStatus('Enter text to find.');
      return;
    }
    const { value, count } = replaceAllQueryText(query, findText, replaceText, caseSensitive);
    if (count === 0) {
      setStatus('No matches found.');
      return;
    }

    const textarea = textareaRef.current;
    const cursor = textarea?.selectionStart || 0;
    const replacementsBeforeCursor = matches.filter(match => match.index < cursor).length;
    const nextCursor = Math.max(0, cursor + replacementsBeforeCursor * (replaceText.length - findText.length));
    onChange(value);
    setStatus(`Replaced ${count} ${count === 1 ? 'match' : 'matches'}.`);
    window.setTimeout(() => {
      if (!textarea) return;
      textarea.focus();
      const boundedCursor = Math.min(nextCursor, value.length);
      textarea.setSelectionRange(boundedCursor, boundedCursor);
    }, 0);
  };

  const closePanel = () => {
    onClose();
    window.setTimeout(() => textareaRef.current?.focus(), 0);
  };

  return (
    <div className="flex flex-wrap items-end gap-2 rounded-lg border border-gray-200 bg-white p-3 shadow-sm" role="region" aria-label="Find and replace in query">
      <label className="flex min-w-[150px] flex-1 flex-col gap-1 text-xs font-semibold text-gray-600">
        Find
        <input
          ref={findInputRef}
          aria-label="Find text"
          value={findText}
          onChange={event => {
            setFindText(event.target.value);
            setStatus('');
          }}
          onKeyDown={event => {
            if (event.key === 'Enter') {
              event.preventDefault();
              findNext();
            } else if (event.key === 'Escape') {
              closePanel();
            }
          }}
          className="h-8 rounded-md border border-gray-300 px-2 font-normal text-gray-900 outline-none focus:border-teal-500 focus:ring-1 focus:ring-teal-500"
        />
      </label>
      <label className="flex min-w-[150px] flex-1 flex-col gap-1 text-xs font-semibold text-gray-600">
        Replace
        <input
          aria-label="Replace with"
          value={replaceText}
          onChange={event => setReplaceText(event.target.value)}
          onKeyDown={event => {
            if (event.key === 'Enter') {
              event.preventDefault();
              replaceCurrent();
            } else if (event.key === 'Escape') {
              closePanel();
            }
          }}
          className="h-8 rounded-md border border-gray-300 px-2 font-normal text-gray-900 outline-none focus:border-teal-500 focus:ring-1 focus:ring-teal-500"
        />
      </label>
      <label className="flex h-8 items-center gap-1.5 px-1 text-xs text-gray-600">
        <input
          type="checkbox"
          checked={caseSensitive}
          onChange={event => setCaseSensitive(event.target.checked)}
        />
        Match case
      </label>
      <button type="button" onClick={findNext} className="cd-qe-tool">Find next</button>
      <button type="button" onClick={replaceCurrent} className="cd-qe-tool">Replace</button>
      <button type="button" onClick={replaceAll} className="cd-qe-tool">Replace all</button>
      <button type="button" onClick={closePanel} aria-label="Close find and replace" className="cd-qe-tool">Close</button>
      <span className="w-full text-xs text-gray-500" aria-live="polite">
        {status || (findText ? `${matches.length} matches` : 'Enter a search term.')}
      </span>
    </div>
  );
}
