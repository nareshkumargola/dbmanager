import useBrowserFullscreen from '../hooks/useBrowserFullscreen';

export default function FullscreenToggle({ className = '', showText = true }) {
  const { isFullscreen, toggleFullscreen } = useBrowserFullscreen();
  const label = isFullscreen ? 'Exit full screen' : 'Full screen';

  return (
    <button
      type="button"
      onClick={toggleFullscreen}
      className={className}
      aria-label={label}
      aria-pressed={isFullscreen}
      title={label}
    >
      <svg width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2.2" viewBox="0 0 24 24" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d={isFullscreen ? 'M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5' : 'M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5'} />
      </svg>
      {showText && <span>{label}</span>}
    </button>
  );
}
