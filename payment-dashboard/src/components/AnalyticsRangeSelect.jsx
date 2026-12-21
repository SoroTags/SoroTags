import { RANGE_OPTIONS } from '../hooks/useAnalyticsRangePreference';

/** @param {{ value: string, onChange: (id: string) => void }} props */
function AnalyticsRangeSelect({ value, onChange }) {
  return (
    <label className="analytics-range-select">
      Range{' '}
      <select value={value} onChange={(e) => onChange(e.target.value)}>
        {RANGE_OPTIONS.map((o) => (
          <option key={o.id} value={o.id}>
            {o.label}
          </option>
        ))}
      </select>
    </label>
  );
}

export default AnalyticsRangeSelect;
