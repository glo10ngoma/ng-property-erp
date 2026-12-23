import { KeyboardEvent, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate } from 'react-router-dom';

export type PaletteEntry = { to: string; label: string; group: string };

function normalize(value: string) {
  return value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
}

/** Aller à n'importe quelle page au clavier : Ctrl+K, taper, Entrée. */
export function CommandPalette({ entries, onClose }: { entries: PaletteEntry[]; onClose: () => void }) {
  const navigate = useNavigate();
  const inputRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const [index, setIndex] = useState(0);

  useEffect(() => inputRef.current?.focus(), []);

  const results = useMemo(() => {
    const q = normalize(query.trim());
    if (!q) return entries.slice(0, 30);
    return entries
      .filter((entry) => normalize(`${entry.label} ${entry.group}`).includes(q))
      .slice(0, 30);
  }, [entries, query]);

  useEffect(() => setIndex(0), [query]);

  function open(entry: PaletteEntry | undefined) {
    if (!entry) return;
    navigate(entry.to);
    onClose();
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setIndex((current) => Math.min(current + 1, results.length - 1));
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setIndex((current) => Math.max(current - 1, 0));
    } else if (event.key === 'Enter') {
      event.preventDefault();
      open(results[index]);
    } else if (event.key === 'Escape') {
      onClose();
    }
  }

  return createPortal(
    <div className="palette-backdrop" onMouseDown={onClose}>
      <div aria-label="Aller à une page" className="palette" onMouseDown={(event) => event.stopPropagation()} role="dialog">
        <input
          aria-label="Rechercher une page"
          className="palette-input"
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={onKeyDown}
          placeholder="Aller à une page : locataires, factures, chantiers…"
          ref={inputRef}
          value={query}
        />
        {results.length === 0 ? (
          <p className="palette-empty">Aucune page ne correspond à « {query} ».</p>
        ) : (
          <ul className="palette-list" role="listbox">
            {results.map((entry, position) => (
              <li
                aria-selected={position === index}
                className="palette-item"
                key={entry.to}
                onClick={() => open(entry)}
                onMouseMove={() => setIndex(position)}
                role="option"
              >
                <span>{entry.label}</span>
                <small>{entry.group}</small>
              </li>
            ))}
          </ul>
        )}
        <div className="palette-hint">
          <span><kbd className="palette-kbd">↑</kbd> <kbd className="palette-kbd">↓</kbd> naviguer</span>
          <span><kbd className="palette-kbd">Entrée</kbd> ouvrir</span>
          <span><kbd className="palette-kbd">Échap</kbd> fermer</span>
        </div>
      </div>
    </div>,
    document.body,
  );
}
