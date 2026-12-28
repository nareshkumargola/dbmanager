import { useCallback, useEffect, useState } from 'react';

const FULLSCREEN_PREFERENCE_KEY = 'allatone:keep-browser-fullscreen';

const getFullscreenPreference = () => {
  try {
    return sessionStorage.getItem(FULLSCREEN_PREFERENCE_KEY) === 'true';
  } catch (error) {
    console.warn('Could not read the fullscreen preference:', error.message);
    return false;
  }
};

const setFullscreenPreference = (enabled) => {
  try {
    if (enabled) sessionStorage.setItem(FULLSCREEN_PREFERENCE_KEY, 'true');
    else sessionStorage.removeItem(FULLSCREEN_PREFERENCE_KEY);
  } catch (error) {
    console.warn('Could not update the fullscreen preference:', error.message);
  }
};

export const restoreBrowserFullscreenPreference = () => {
  if (!getFullscreenPreference() || document.fullscreenElement) return;
  if (typeof document.documentElement.requestFullscreen !== 'function') return;

  document.documentElement.requestFullscreen().catch((error) => {
    console.warn('Could not preserve browser fullscreen after sign in:', error.message);
  });
};

export default function useBrowserFullscreen() {
  const [isFullscreen, setIsFullscreen] = useState(() => Boolean(document.fullscreenElement));

  useEffect(() => {
    const syncFullscreen = () => setIsFullscreen(Boolean(document.fullscreenElement));
    const clearPreferenceOnEscape = (event) => {
      if (event.key !== 'Escape' || !document.fullscreenElement) return;
      window.setTimeout(() => {
        if (!document.fullscreenElement) setFullscreenPreference(false);
      }, 0);
    };

    document.addEventListener('fullscreenchange', syncFullscreen);
    document.addEventListener('keydown', clearPreferenceOnEscape);
    return () => {
      document.removeEventListener('fullscreenchange', syncFullscreen);
      document.removeEventListener('keydown', clearPreferenceOnEscape);
    };
  }, []);

  const toggleFullscreen = useCallback(() => {
    if (document.fullscreenElement) {
      setFullscreenPreference(false);
      document.exitFullscreen().catch((error) => {
        console.warn('Could not exit browser fullscreen:', error.message);
      });
      return;
    }

    if (typeof document.documentElement.requestFullscreen !== 'function') {
      console.warn('Browser fullscreen is not supported on this device.');
      return;
    }

    setFullscreenPreference(true);
    document.documentElement.requestFullscreen().catch((error) => {
      setFullscreenPreference(false);
      console.warn('Could not enter browser fullscreen:', error.message);
    });
  }, []);

  return { isFullscreen, toggleFullscreen };
}
