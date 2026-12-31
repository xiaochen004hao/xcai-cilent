import { useEffect, type ButtonHTMLAttributes, type ReactNode } from "react";
import { X } from "lucide-react";
import { cn } from "../utils/cn";
import type { Tone } from "../lib/format";

const TONES: Record<Tone, string> = {
  gray: "bg-muted text-sub",
  green: "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300",
  amber: "bg-amber-500/15 text-amber-700 dark:text-amber-300",
  red: "bg-rose-500/12 text-rose-700 dark:text-rose-300",
  blue: "bg-sky-500/12 text-sky-700 dark:text-sky-300",
  violet: "bg-violet-500/12 text-violet-700 dark:text-violet-300",
  accent: "bg-accent/12 text-accent",
};

export function Badge({ tone = "gray", children, dot, title }: { tone?: Tone; children: ReactNode; dot?: boolean; title?: string }) {
  return (
    <span title={title} className={cn("inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-medium", TONES[tone])}>
      {dot && <span className="size-1.5 rounded-full bg-current" />}
      {children}
    </span>
  );
}

type BtnProps = ButtonHTMLAttributes<HTMLButtonElement> & { variant?: "primary" | "outline" | "ghost" | "danger"; size?: "sm" | "md" | "icon" };
export function Button({ variant = "outline", size = "md", className, ...rest }: BtnProps) {
  return (
    <button
      type="button"
      className={cn(
        "inline-flex shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-lg font-medium transition disabled:cursor-not-allowed disabled:opacity-45",
        size === "md" && "h-9 px-3.5 text-sm",
        size === "sm" && "h-7.5 px-2.5 text-xs",
        size === "icon" && "size-9",
        variant === "primary" && "bg-accent text-white hover:brightness-110",
        variant === "outline" && "border border-line bg-surface hover:bg-muted",
        variant === "ghost" && "text-sub hover:bg-muted hover:text-ink",
        variant === "danger" && "bg-rose-600 text-white hover:bg-rose-500",
        className,
      )}
      {...rest}
    />
  );
}

export function Card({ title, desc, action, children, className }: { title?: ReactNode; desc?: ReactNode; action?: ReactNode; children?: ReactNode; className?: string }) {
  return (
    <section className={cn("min-w-0 rounded-2xl border border-line bg-surface p-4 sm:p-5", className)}>
      {title && (
        <header className="mb-4 flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h3 className="font-semibold">{title}</h3>
            {desc && <p className="mt-0.5 text-xs text-sub">{desc}</p>}
          </div>
          {action}
        </header>
      )}
      {children}
    </section>
  );
}

export function Switch({ checked, onChange, label, disabled }: { checked: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cn("relative h-6 w-11 shrink-0 cursor-pointer rounded-full transition disabled:opacity-50", checked ? "bg-accent" : "bg-line-strong")}
    >
      <span className={cn("absolute top-0.5 left-0.5 size-5 rounded-full bg-white shadow transition-transform", checked && "translate-x-5")} />
    </button>
  );
}

export function Segmented<T extends string>({ value, options, onChange }: { value: T; options: { value: T; label: ReactNode }[]; onChange: (v: T) => void }) {
  return (
    <div className="inline-flex max-w-full gap-0.5 overflow-x-auto rounded-lg bg-muted p-0.5">
      {options.map((o) => (
        <button
          type="button"
          key={o.value}
          onClick={() => onChange(o.value)}
          className={cn("cursor-pointer whitespace-nowrap rounded-md px-2.5 py-1 text-xs font-medium transition", value === o.value ? "bg-surface text-ink shadow-sm" : "text-sub hover:text-ink")}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function Avatar({ name, url, size = "size-9", bot }: { name: string; url?: string; size?: string; bot?: boolean }) {
  let h = 0;
  for (const c of String(name)) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return (
    <span
      className={cn("relative grid shrink-0 place-items-center overflow-hidden rounded-full text-sm font-semibold text-white", size, bot && "bg-accent")}
      style={bot ? undefined : { background: `hsl(${h % 360} 48% 48%)` }}
    >
      {[...String(name || "?")][0]?.toUpperCase()}
      {url && <img src={url} alt="" loading="lazy" referrerPolicy="no-referrer" className="absolute inset-0 size-full object-cover" onError={(e) => e.currentTarget.remove()} />}
    </span>
  );
}

export function Empty({ icon, title, children }: { icon?: ReactNode; title: string; children?: ReactNode }) {
  return (
    <div className="flex flex-col items-center gap-2 px-4 py-10 text-center text-sub">
      {icon}
      <p className="text-sm font-medium text-ink">{title}</p>
      {children && <div className="max-w-xs text-xs">{children}</div>}
    </div>
  );
}

export function Modal({ title, onClose, children, footer, side }: { title: string; onClose: () => void; children: ReactNode; footer?: ReactNode; side?: boolean }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <div className={cn("fixed inset-0 z-40 flex bg-black/45 backdrop-blur-[2px]", side ? "justify-end" : "items-center justify-center p-4")} onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div role="dialog" aria-modal="true" aria-label={title} className={cn("flex flex-col border-line bg-surface shadow-2xl", side ? "h-full w-full max-w-sm border-l" : "max-h-[85dvh] w-full max-w-lg rounded-2xl border")}>
        <header className="flex items-center justify-between border-b border-line py-2.5 pr-2.5 pl-5">
          <h3 className="font-semibold">{title}</h3>
          <Button variant="ghost" size="icon" onClick={onClose} aria-label="关闭">
            <X className="size-4" />
          </Button>
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto p-5">{children}</div>
        {footer && <footer className="flex justify-end gap-2 border-t border-line p-3">{footer}</footer>}
      </div>
    </div>
  );
}

export const inputCls = "h-9 w-full min-w-0 rounded-lg border border-line bg-surface px-3 text-sm outline-none transition placeholder:text-sub/70 focus:border-accent focus:ring-3 focus:ring-accent/15";
