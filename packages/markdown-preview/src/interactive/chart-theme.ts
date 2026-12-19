import type { RechartsTheme } from 'recharts';

// Recharts owns series assignment, child discovery and explicit prop precedence.
// CSS variables follow the enclosing conversation without replacing the provider.
export const chartTheme: RechartsTheme = {
  graphicalItems: Array.from({ length: 6 }, (_, index) => {
    const color = `var(--series-${index + 1})`;
    return { fill: color, stroke: color };
  }),
  axis: { stroke: 'var(--mar-text-muted, var(--muted))' },
  grid: { stroke: 'var(--border)' },
  cursor: { fill: 'var(--surface-3)', stroke: 'var(--border)', fillOpacity: 0.5 },
  legend: { labelStyle: { color: 'var(--fg)' } },
  tooltip: {
    contentStyle: {
      backgroundColor: 'var(--mar-control-bg-color-overlay, var(--surface))',
      border: '1px solid var(--border)',
      borderRadius: 'var(--mar-radius-surface, 0.75rem)',
      color: 'var(--fg)',
      padding: '0.45rem 0.65rem'
    },
    itemStyle: { color: 'var(--fg)' },
    labelStyle: { fontWeight: 650 }
  }
};
