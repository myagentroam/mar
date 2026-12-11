import { useMemo, type ComponentProps, type CSSProperties, type ReactElement } from 'react';
import { renderToString } from 'katex';
import { ResponsiveContainer } from 'recharts';

export {
  AreaChart,
  BarChart,
  CartesianGrid,
  Cell,
  ComposedChart,
  Legend,
  LineChart,
  PieChart,
  ReferenceDot,
  ReferenceLine,
  Tooltip,
  XAxis,
  YAxis
} from 'recharts';
import { Area as ChartArea, Bar as ChartBar, Line as ChartLine, Pie as ChartPie } from 'recharts';

export function Area(props: ComponentProps<typeof ChartArea>) {
  return <ChartArea isAnimationActive={false} {...props} />;
}
export function Bar(props: ComponentProps<typeof ChartBar>) {
  return <ChartBar isAnimationActive={false} {...props} />;
}
export function Line(props: ComponentProps<typeof ChartLine>) {
  return <ChartLine isAnimationActive={false} {...props} />;
}
export function Pie(props: ComponentProps<typeof ChartPie>) {
  return <ChartPie isAnimationActive={false} {...props} />;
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
