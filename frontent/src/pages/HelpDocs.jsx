import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import Navbar from '../components/Navbar';
import { copyText } from '../utils/adminHelpers';
import { HELP_ARTICLES, HELP_TOPICS } from '../utils/helpArticles';

const POPULAR = ['Add a connection', 'Cloud database', 'Keyboard shortcuts', 'Export audit report', 'Font size'];

const Icon = ({ children, className = 'w-4 h-4' }) => (
  <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{children}</svg>
);

// Topic icons come from helpArticles.js as path data
const drawIcon = (icon) => (Array.isArray(icon) ? icon.map((part) => <path key={part.key} d={part.d} />) : icon);

// Plain text of an article, for searching
const textOf = (article) => [
  article.title, article.summary, article.where, ...(article.steps || []), ...(article.points || []),
  ...(article.tips || []).map((tip) => tip.text), ...(article.code || []).map((code) => `${code.label} ${code.text}`),
  ...(article.tags || []),
].join(' ').replace(/\*\*|\[\[|\]\]/g, '').toLowerCase();

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Marks the search words inside a piece of text
function Highlight({ text, words }) {
  if (!words.length) return text;
  const parts = text.split(new RegExp(`(${words.map(escapeRegExp).join('|')})`, 'gi'));
  return parts.map((part, index) => (
    words.some((word) => part.toLowerCase() === word)
      ? <mark key={index} className="hd-mark">{part}</mark>
      : <Fragment key={index}>{part}</Fragment>
  ));
}

// Small markup used in the articles: **bold** and [[Ctrl+Enter]] for keys
function Rich({ text, words }) {
  return text.split(/(\*\*[^*]+\*\*|\[\[[^\]]+\]\])/g).map((part, index) => {
    if (part.startsWith('**')) return <b key={index}><Highlight text={part.slice(2, -2)} words={words} /></b>;
    if (part.startsWith('[[')) return <kbd key={index} className="hd-kbd">{part.slice(2, -2)}</kbd>;
    return <Fragment key={index}><Highlight text={part} words={words} /></Fragment>;
  });
}

function CodeBlock({ label, text }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    if (await copyText(text)) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    }
  };
  return (
    <div className="hd-code">
      {label && <p className="hd-code-label">{label}</p>}
      <pre>{text}</pre>
      <button type="button" className="hd-copy" onClick={copy} aria-label={`Copy ${label || 'code'}`}>{copied ? 'Copied' : 'Copy'}</button>
    </div>
  );
}

export default function HelpDocs() {
  const navigate = useNavigate();
  const location = useLocation();
  const searchRef = useRef(null);
  const [query, setQuery] = useState('');
  const [topic, setTopic] = useState('all');
  // An article named in the address (#article-id) starts open
  const [openIds, setOpenIds] = useState(() => new Set(location.hash ? [location.hash.slice(1)] : []));

  // Opening a #link while the page is already open: open that guide and scroll to it
  useEffect(() => {
    if (!location.hash) return undefined;
    const id = location.hash.slice(1);
    const timer = setTimeout(() => {
      // A search or topic could hide the guide, so show everything again
      setQuery('');
      setTopic('all');
      setOpenIds((current) => (current.has(id) ? current : new Set([...current, id])));
      document.getElementById(id)?.scrollIntoView({ block: 'start', behavior: 'smooth' });
    }, 100);
    return () => clearTimeout(timer);
  }, [location.hash]);

  // "/" jumps to the search box
  useEffect(() => {
    const onKey = (event) => {
      if (event.key !== '/' || event.ctrlKey || event.metaKey || event.altKey) return;
      const tag = document.activeElement?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || document.activeElement?.isContentEditable) return;
      event.preventDefault();
      searchRef.current?.focus();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  const searchable = useMemo(() => new Map(HELP_ARTICLES.map((article) => [article.id, textOf(article)])), []);
  const words = useMemo(() => query.trim().toLowerCase().split(/\s+/).filter(Boolean), [query]);
  const matchesSearch = (article) => words.every((word) => searchable.get(article.id).includes(word));
  const searched = HELP_ARTICLES.filter(matchesSearch);
  const visible = searched.filter((article) => topic === 'all' || article.topic === topic);
  const topicCount = (id) => (id === 'all' ? searched.length : searched.filter((article) => article.topic === id).length);
  const currentTopic = HELP_TOPICS.find((item) => item.id === topic);

  const toggle = (id) => setOpenIds((current) => {
    const next = new Set(current);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  });
  const allOpen = visible.length > 0 && visible.every((article) => openIds.has(article.id));
  const setAll = (open) => setOpenIds(open ? new Set(visible.map((article) => article.id)) : new Set());
  const search = (text) => {
    setQuery(text);
    setTopic('all');
    searchRef.current?.focus();
  };

  return (
    <div className="hd-page">
      <Navbar backTo="/dashboard" backText="Dashboard" />

      <div className="hd-wrap">
        <section className="hd-hero">
          <p className="hd-eyebrow">Allatone DMS · Help Center</p>
          <h1 className="hd-title">How can we help?</h1>
          <p className="hd-lead">Step-by-step guides for connections, the query editor, monitoring, backups, audit logs and your settings.</p>
          <div className="hd-search">
            <Icon className="w-5 h-5"><circle cx="11" cy="11" r="7" /><path d="M21 21l-4.35-4.35" /></Icon>
            <input
              ref={searchRef}
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search guides, e.g. MongoDB URL, backup, shortcuts"
              aria-label="Search the help guides"
            />
            {query
              ? <button type="button" className="hd-search-clear" onClick={() => search('')}>Clear</button>
              : <span className="hd-search-key" aria-hidden="true">Press /</span>}
          </div>
          <div className="hd-popular">
            <span>Popular:</span>
            {POPULAR.map((item) => <button key={item} type="button" onClick={() => search(item)}>{item}</button>)}
          </div>
          <div className="hd-hero-stats">
            <span><b>{HELP_ARTICLES.length}</b> guides</span>
            <span><b>{HELP_TOPICS.length}</b> topics</span>
          </div>
        </section>

        <div className="hd-layout">
          <nav className="hd-topics" aria-label="Help topics">
            <p className="hd-topics-label">Topics</p>
            {[{ id: 'all', label: 'All guides', icon: <><rect x="3" y="3" width="7" height="7" rx="1.5" /><rect x="14" y="3" width="7" height="7" rx="1.5" /><rect x="3" y="14" width="7" height="7" rx="1.5" /><rect x="14" y="14" width="7" height="7" rx="1.5" /></> }, ...HELP_TOPICS].map((item) => (
              <button
                key={item.id}
                type="button"
                className={`hd-topic ${topic === item.id ? 'is-active' : ''}`}
                aria-pressed={topic === item.id}
                onClick={() => setTopic(item.id)}
              >
                <span className="hd-topic-icon"><Icon>{drawIcon(item.icon)}</Icon></span>
                {item.label}
                <span className="hd-topic-count">{topicCount(item.id)}</span>
              </button>
            ))}
          </nav>

          <main>
            <div className="hd-results-head">
              <div>
                <h2 className="hd-results-title">{query ? `Results for "${query.trim()}"` : currentTopic?.label || 'All guides'}</h2>
                <p className="hd-results-sub">
                  {visible.length} {visible.length === 1 ? 'guide' : 'guides'}
                  {!query && currentTopic ? ` · ${currentTopic.desc}` : ''}
                </p>
              </div>
              {visible.length > 1 && (
                <div className="hd-results-tools">
                  <button type="button" className="hd-link-btn" onClick={() => setAll(!allOpen)}>{allOpen ? 'Collapse all' : 'Expand all'}</button>
                </div>
              )}
            </div>

            {visible.length === 0 ? (
              <div className="hd-empty">
                <p className="hd-empty-title">No guide matches "{query.trim()}"</p>
                <p className="hd-empty-text">Try fewer or different words, or look through a topic on the left.</p>
                <button type="button" className="hd-link-btn mt-3" onClick={() => search('')}>Show all guides</button>
              </div>
            ) : (
              <div className="hd-articles">
                {visible.map((article) => {
                  const open = openIds.has(article.id);
                  const topicInfo = HELP_TOPICS.find((item) => item.id === article.topic);
                  return (
                    <article key={article.id} id={article.id} className={`hd-article ${open ? 'is-open' : ''}`}>
                      <button
                        type="button"
                        className="hd-article-head"
                        onClick={() => toggle(article.id)}
                        aria-expanded={open}
                        aria-controls={`${article.id}-body`}
                      >
                        <span className="hd-article-icon"><Icon className="w-5 h-5">{drawIcon(topicInfo?.icon)}</Icon></span>
                        <span className="min-w-0 flex-1">
                          <span className="hd-article-title block"><Highlight text={article.title} words={words} /></span>
                          <span className="hd-article-summary block"><Highlight text={article.summary} words={words} /></span>
                        </span>
                        <span className="hd-article-topic">{topicInfo?.label}</span>
                        <Icon className="hd-chevron w-4 h-4"><path d="M9 18l6-6-6-6" /></Icon>
                      </button>

                      {open && (
                        <div className="hd-article-body" id={`${article.id}-body`}>
                          {article.where && (
                            <p className="hd-where">
                              <Icon className="w-3.5 h-3.5"><path d="M12 21s-7-5.6-7-11a7 7 0 0114 0c0 5.4-7 11-7 11z" /><circle cx="12" cy="10" r="2.5" /></Icon>
                              <Rich text={article.where} words={words} />
                            </p>
                          )}
                          {article.steps?.length > 0 && (
                            <>
                              <p className="hd-section-label">Steps</p>
                              <ol className="hd-steps">{article.steps.map((step) => <li key={step}><Rich text={step} words={words} /></li>)}</ol>
                            </>
                          )}
                          {article.points?.length > 0 && (
                            <>
                              <p className="hd-section-label">{article.pointsLabel || 'Good to know'}</p>
                              <ul className="hd-points">{article.points.map((point) => <li key={point}><Rich text={point} words={words} /></li>)}</ul>
                            </>
                          )}
                          {article.code?.map((code) => <CodeBlock key={code.label + code.text} label={code.label} text={code.text} />)}
                          {article.tips?.map((tip) => (
                            <div key={tip.text} className={`hd-tip ${tip.warn ? 'is-warn' : ''}`}>
                              <Icon>{tip.warn
                                ? <path d="M12 8v5M12 16.5h.01M10.3 3.9L1.8 18a2 2 0 001.7 3h17a2 2 0 001.7-3L13.7 3.9a2 2 0 00-3.4 0z" />
                                : <><circle cx="12" cy="12" r="9" /><path d="M12 11v5M12 7.5h.01" /></>}
                              </Icon>
                              <span><Rich text={tip.text} words={words} /></span>
                            </div>
                          ))}
                          {(article.tags?.length > 0 || article.link) && (
                            <div className="hd-article-foot">
                              <div className="hd-tags">
                                {article.tags?.map((tag) => <button key={tag} type="button" onClick={() => search(tag)}>#{tag}</button>)}
                              </div>
                              {article.link && (
                                <button type="button" className="hd-open-btn" onClick={() => navigate(article.link.to)}>
                                  {article.link.label}
                                  <Icon className="w-3.5 h-3.5"><path d="M5 12h14M13 6l6 6-6 6" /></Icon>
                                </button>
                              )}
                            </div>
                          )}
                        </div>
                      )}
                    </article>
                  );
                })}
              </div>
            )}

            <div className="hd-help-more">
              {[
                { to: '/status', title: 'System Status', text: 'See if the server, database and your connections are healthy.', icon: <path d="M3 12h4l3-8 4 16 3-8h4" /> },
                { to: '/profile?tab=settings', title: 'Your settings', text: 'Theme, font size, notifications and sign-in options.', icon: <><circle cx="12" cy="12" r="3" /><path d="M12 2v3M12 19v3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M2 12h3M19 12h3M4.9 19.1L7 17M17 7l2.1-2.1" /></> },
                { to: '/legal-policies', title: 'Legal & Policies', text: 'How your data and connection details are handled.', icon: <path d="M12 3l7.5 3v5.5c0 4.6-3.2 8.3-7.5 9.5-4.3-1.2-7.5-4.9-7.5-9.5V6L12 3z" /> },
              ].map((card) => (
                <button key={card.to} type="button" className="hd-help-card" onClick={() => navigate(card.to)}>
                  <span className="hd-article-icon"><Icon className="w-5 h-5">{card.icon}</Icon></span>
                  <span><b>{card.title}</b><span>{card.text}</span></span>
                </button>
              ))}
            </div>
          </main>
        </div>
      </div>
    </div>
  );
}
