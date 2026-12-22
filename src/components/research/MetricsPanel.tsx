import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { METRICS, series, when, type Experiment, type Metric, type Point } from "./model";
import { Note } from "./parts";

const label = (metric: Metric) => t(`researchT3.manage.metric.${metric}` as LocaleKey);

const WIDTH = 300, HEIGHT = 72, PAD = 6;

/** One recorded series: a mark per recorded value, a line only between recorded values, no axis the data does not support. */
function Chart({ metric, points }: { metric: Metric; points: Point[] }) {
  const values = points.map((point) => point.value), low = Math.min(...values), high = Math.max(...values);
  const first = points[0]!.at, span = points[points.length - 1]!.at - first;
  const x = (point: Point) => span === 0 ? WIDTH / 2 : PAD + (point.at - first) / span * (WIDTH - 2 * PAD);
  const y = (point: Point) => high === low ? HEIGHT / 2 : HEIGHT - PAD - (point.value - low) / (high - low) * (HEIGHT - 2 * PAD);
  return (
    <figure className="flex min-w-0 flex-col gap-1" data-research-chart={metric}>
      <figcaption className="flex min-w-0 flex-wrap justify-between gap-x-3 text-[12px] text-ink-secondary">
        <span>{label(metric)}</span>
        <span className="tabular-nums">{t("researchT3.manage.range", { low: String(low), high: String(high), count: points.length })}</span>
      </figcaption>
      <svg viewBox={`0 0 ${WIDTH} ${HEIGHT}`} role="img" aria-label={label(metric)} className="h-auto w-full max-w-[300px] text-accent">
        {points.length > 1 && <polyline fill="none" stroke="currentColor" strokeWidth={2} points={points.map((point) => `${x(point)},${y(point)}`).join(" ")} />}
        {points.map((point, index) => <circle key={index} cx={x(point)} cy={y(point)} r={points.length > 60 ? 1.5 : 4} fill="currentColor"><title>{`${when(point.at)} · ${point.value}`}</title></circle>)}
      </svg>
      <details className="text-[12px] text-ink-secondary">
        <summary className="cursor-pointer">{t("researchT3.manage.values")}</summary>
        <div className="max-h-48 overflow-auto" tabIndex={0}>
          <table className="w-full tabular-nums"><tbody>
            {points.map((point, index) => <tr key={index}><td>{when(point.at)}</td><td className="text-end text-ink">{point.value}</td></tr>)}
          </tbody></table>
        </div>
      </details>
    </figure>
  );
}

export function MetricsPanel({ experiment }: { experiment: Experiment }) {
  const recorded = METRICS.map((metric) => ({ metric, points: series(experiment, metric) }));
  const missing = recorded.filter((item) => item.points.length === 0);
  const { state, references } = experiment.checkpoint;
  return (
    <div className="flex min-w-0 flex-col gap-2" data-research-metrics>
      {recorded.filter((item) => item.points.length > 0).map((item) => <Chart key={item.metric} metric={item.metric} points={item.points} />)}
      {missing.length > 0 && <div data-research-not-collected>
        <Note>{t("researchT3.manage.notCollected", { names: missing.map((item) => label(item.metric)).join(", ") })}</Note>
      </div>}
      <div data-research-artifacts>
        <Note>{t("researchT3.manage.artifacts")}</Note>
        <Note>{state === "available" && references.length ? t("researchT3.manage.checkpoints", { names: references.join(", ") }) : t(state === "not-supported" ? "researchT3.manage.checkpointUnsupported" : "researchT3.manage.checkpointUnknown")}</Note>
      </div>
    </div>
  );
}
