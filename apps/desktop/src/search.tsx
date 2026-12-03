import { Search } from 'lucide-react';

// Settings' search boxes (Tools, Connectors, Accounts): every word typed must
// appear somewhere in what a row says, in any order, case ignored.
export const queryWords = (query: string) => query.toLowerCase().split(/\s+/).filter(Boolean);
export const matches = (words: string[], ...parts: (string | null | undefined)[]) => {
  if (!words.length) return true;
  const hay = parts.filter(Boolean).join(' ').toLowerCase();
  return words.every(w => hay.includes(w));
};

export function SearchBox({ value, onChange, label }: { value: string; onChange: (v: string) => void; label: string }) {
  return (
    <label className="model-search stools-search">
      <Search size={14} />
      <input
        value={value}
        placeholder={label}
        aria-label={label}
        onChange={e => onChange(e.target.value)}
        onKeyDown={e => {
          // Escape clears the box first; a second one closes Settings.
          if (e.key === 'Escape' && value) {
            e.stopPropagation();
            e.nativeEvent.stopImmediatePropagation();
            onChange('');
          }
        }}
      />
    </label>
  );
}
