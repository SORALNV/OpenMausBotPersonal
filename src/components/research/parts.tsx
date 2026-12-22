import { useId, useState, type ReactNode } from "react";
import { Check, ChevronDown, ChevronRight } from "lucide-react";

export const buttonCls = "ui-button ui-button-sm";

export function Heading({ children }: { children: ReactNode }) {
  return <h3 className="text-[13px] font-medium text-ink">{children}</h3>;
}

export function Fact({ label, value, ...rest }: { label: string; value: ReactNode; "data-research-fact"?: string }) {
  return (
    <div className="flex min-w-0 items-baseline justify-between gap-3 text-[13px]" {...rest}>
      <span className="shrink-0 text-ink-secondary">{label}</span>
      <span className="min-w-0 truncate text-right text-ink">{value}</span>
    </div>
  );
}

export function Notice({ tone, children }: { tone: "error" | "status"; children: ReactNode }) {
  return tone === "error"
    ? <p role="alert" className="text-[12px] leading-relaxed text-danger">{children}</p>
    : <p role="status" className="flex items-center gap-1 text-[12px] text-success"><Check size={13} aria-hidden="true" />{children}</p>;
}

export function Note({ children, tone }: { children: ReactNode; tone?: "warning" }) {
  return <p className={`break-words text-[12px] leading-relaxed ${tone === "warning" ? "text-warning" : "text-ink-secondary"}`}>{children}</p>;
}

export function Disclosure({ label, children }: { label: string; children: () => ReactNode }) {
  const [open, setOpen] = useState(false);
  const [shown, setShown] = useState(false);
  const id = useId();
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div>
        <button type="button" className={`${buttonCls} ui-button-ghost`} aria-expanded={open} aria-controls={id} onClick={() => { setOpen(!open); setShown(true); }}>
          {open ? <ChevronDown size={12} aria-hidden="true" /> : <ChevronRight size={12} aria-hidden="true" />}{label}
        </button>
      </div>
      <div id={id} hidden={!open} className="flex min-w-0 flex-col gap-1">{shown && children()}</div>
    </div>
  );
}
