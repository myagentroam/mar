import { useMemo, type ComponentProps, type CSSProperties, type ReactElement } from 'react';
import { renderToString } from 'katex';
import { ResponsiveContainer } from 'recharts';

export {
  AreaChart,
  BarChart,
  Cell,
  ComposedChart,
  Legend,
  LineChart,
  PieChart,
  ReferenceDot,
  ReferenceLine
} from 'recharts';
import {
  Area as ChartArea,
  Bar as ChartBar,
  CartesianGrid as ChartGrid,
  Line as ChartLine,
  Pie as ChartPie,
  Tooltip as ChartTooltip,
  XAxis as ChartXAxis,
  YAxis as ChartYAxis
} from 'recharts';

// Style the UI4A defaults without overriding authored props or the raw Recharts exports.
const series = 'var(--series-1)';
const axis = {
  stroke: 'var(--border)',
  tick: { fill: 'var(--mar-text-muted, var(--muted))', fontSize: '0.875em' },
  tickLine: false,
  tickMargin: 6
};

export function CartesianGrid(props: ComponentProps<typeof ChartGrid>) {
  return <ChartGrid stroke="var(--mar-border-subtle, var(--border))" vertical={false} {...props} />;
}
export function XAxis(props: ComponentProps<typeof ChartXAxis>) {
  return <ChartXAxis {...axis} {...props} />;
}
export function YAxis(props: ComponentProps<typeof ChartYAxis>) {
  return <ChartYAxis {...axis} {...props} />;
}
export function Tooltip({
  contentStyle,
  labelStyle,
  itemStyle,
  ...props
}: ComponentProps<typeof ChartTooltip>) {
  return (
    <ChartTooltip
      isAnimationActive={false}
      cursor={{ fill: 'var(--surface-3)', fillOpacity: 0.5, stroke: 'var(--border)' }}
      contentStyle={{
        backgroundColor: 'var(--mar-control-bg-color-overlay, var(--surface))',
        border: '1px solid var(--border)',
        borderRadius: 'var(--mar-radius-surface, 0.75rem)',
        color: 'var(--fg)',
        padding: '0.45rem 0.65rem',
        ...contentStyle
      }}
      labelStyle={{ fontWeight: 650, ...labelStyle }}
      itemStyle={{ color: 'var(--fg)', ...itemStyle }}
      {...props}
    />
  );
}

export function Area(props: ComponentProps<typeof ChartArea>) {
  return (
    <ChartArea
      isAnimationActive={false}
      stroke={series}
      fill={series}
      fillOpacity={0.2}
      {...props}
    />
  );
}
export function Bar(props: ComponentProps<typeof ChartBar>) {
  // A uniform radius works for horizontal and negative bars as well as positive columns.
  return <ChartBar isAnimationActive={false} fill={series} radius={4} {...props} />;
}
export function Line(props: ComponentProps<typeof ChartLine>) {
  return <ChartLine isAnimationActive={false} stroke={series} strokeWidth={2} {...props} />;
}
export function Pie(props: ComponentProps<typeof ChartPie>) {
  return <ChartPie isAnimationActive={false} fill={series} {...props} />;
}

export function ChartContainer({
  children,
  height = 240,
  style,
  ...props
}: Omit<ComponentProps<'div'>, 'children'> & { children?: ReactElement; height?: number }) {
  return (
    <div style={{ minWidth: 0, ...style }} {...props}>
      {children && (
        <ResponsiveContainer width="100%" height={height}>
          {children}
        </ResponsiveContainer>
      )}
    </div>
  );
}

type FormulaProps = { value?: string; block?: boolean; className?: string; style?: CSSProperties };
export function LaTeX({ value = '', block = false, ...props }: FormulaProps) {
  const html = useMemo(() => {
    try {
      return renderToString(value, {
        displayMode: block,
        trust: false,
        maxExpand: 250,
        maxSize: 20,
        output: 'mathml'
      });
    } catch {
      return undefined;
    }
  }, [value, block]);
  const Tag = block ? 'div' : 'span';
  return html === undefined ? (
    <Tag {...props}>{value}</Tag>
  ) : (
    <Tag {...props} dangerouslySetInnerHTML={{ __html: html }} />
  );
}
export function MathBlock(props: Omit<FormulaProps, 'block'>) {
  return <LaTeX {...props} block />;
}
