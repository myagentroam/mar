import { useId, useState, type ComponentProps, type ReactNode, type KeyboardEvent } from 'react';

/** Public local component contract from MindLab-Research/macaron-artifacts (Apache-2.0).
 * MAR implements these controls with native elements and its own theme, without host capabilities.
 */
export function Button({
  variant = 'primary',
  size = 'md',
  type = 'button',
  ...props
}: ComponentProps<'button'> & {
  variant?: 'primary' | 'secondary' | 'ghost' | 'danger';
  size?: 'sm' | 'md';
}) {
  return <button type={type} data-ui4a-button={variant} data-size={size} {...props} />;
}

export function Field({
  label,
  hint,
  'aria-describedby': describedBy,
  id,
  ...props
}: ComponentProps<'input'> & { label: string; hint?: string }) {
  const fallback = useId();
  const inputId = id ?? fallback;
  const description = new Set(describedBy?.split(/\s+/).filter(Boolean));
  if (hint) description.add(inputId + '-hint');
  return (
    <div data-ui4a-field>
      <label htmlFor={inputId}>{label}</label>
      <input id={inputId} aria-describedby={[...description].join(' ') || undefined} {...props} />
      {hint && <small id={`${inputId}-hint`}>{hint}</small>}
    </div>
  );
}

export function Card(props: ComponentProps<'div'>) {
  return <div data-ui4a-card="" {...props} />;
}

export function Badge(props: ComponentProps<'span'>) {
  return <span data-ui4a-badge="" {...props} />;
}

export function Tabs({
  items,
  value,
  onChange,
  'aria-label': label,
  'aria-labelledby': labelledBy
}: {
  'aria-label'?: string;
  'aria-labelledby'?: string;
  items: { id: string; label: ReactNode; children: ReactNode }[];
  value?: string;
  onChange?: (id: string) => void;
}) {
  const prefix = useId();
  const [own, setOwn] = useState<string>();
  const active = items.find(({ id }) => id === (value ?? own))?.id ?? items[0]?.id;
  function select(id: string) {
    if (value === undefined) setOwn(id);
    onChange?.(id);
  }
  function move(event: KeyboardEvent<HTMLDivElement>) {
    const buttons = [...event.currentTarget.querySelectorAll('button')];
    const current = buttons.indexOf(event.target as HTMLButtonElement);
    if (current < 0) return;
    const next =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? buttons.length - 1
          : event.key === 'ArrowLeft'
            ? (current + buttons.length - 1) % buttons.length
            : event.key === 'ArrowRight'
              ? (current + 1) % buttons.length
              : -1;
    if (next < 0) return;
    event.preventDefault();
    buttons[next]?.focus();
    if (items[next]) select(items[next].id);
  }
  return (
    <div>
      <div
        data-ui4a-tabs=""
        role="tablist"
        aria-label={label}
        aria-labelledby={labelledBy}
        onKeyDown={move}
      >
        {items.map(({ id, label }, i) => (
          <button
            type="button"
            key={id}
            id={`${prefix}-tab-${i}`}
            role="tab"
            aria-controls={`${prefix}-panel-${i}`}
            aria-selected={id === active}
            tabIndex={id === active ? 0 : -1}
            onClick={() => select(id)}
          >
            {label}
          </button>
        ))}
      </div>
      {items.map(({ id, children }, i) => (
        <div
          key={id}
          id={`${prefix}-panel-${i}`}
          role="tabpanel"
          tabIndex={
            id === active && (typeof children === 'string' || typeof children === 'number')
              ? 0
              : undefined
          }
          aria-labelledby={`${prefix}-tab-${i}`}
          hidden={id !== active}
        >
          {children}
        </div>
      ))}
    </div>
  );
}

export function Disclosure({
  title,
  children,
  defaultOpen
}: {
  title: ReactNode;
  children: ReactNode;
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen ?? false);
  return (
    <details open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>{title}</summary>
      {children}
    </details>
  );
}
