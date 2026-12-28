import { useNavigate } from 'react-router-dom';
import './AppFooter.css';

export default function AppFooter() {
  const navigate = useNavigate();
  const year = new Date().getFullYear();

  return (
    <footer className="app-footer" aria-label="Application footer">
      <div className="af-brand">
        <img src="/assets/allatone_mark.svg" alt="" className="af-mark" draggable="false" />
        <span>© {year} Allatone DMS</span>
        <span className="af-divider" aria-hidden="true" />
        <span className="af-caption">Database Management System</span>
      </div>

      <div className="af-actions">
        <span className="af-secure">
          <span className="af-secure-dot" aria-hidden="true" />
          Secure workspace
        </span>
        <button type="button" className="af-help" onClick={() => navigate('/help-docs')}>
          Help Center
        </button>
      </div>
    </footer>
  );
}
