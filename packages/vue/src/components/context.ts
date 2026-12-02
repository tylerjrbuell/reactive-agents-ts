/**
 * Context-window blocks: `ContextGauge`, `ContextChart`, `ContextAttribution` and `ContextFindings`.
 * They draw the ui-core view models they are given; colours are the `--ra-ctx-*` series in
 * `styles.css`, and colour is never the only channel (every slice is named in a legend, a ranked
 * list and a table).
 */
import { defineComponent, h, ref, type PropType, type VNode } from "vue";
import {
  CONTEXT_SECTION_IDS,
  CONTEXT_SECTION_LABELS,
  barLayout,
  contextPressureOf,
  describeAttribution,
  describePoint,
  describeTimeline,
  donutSegments,
  formatContextTokens,
  formatShare,
  pressureTone,
  rankedSections,
  windowLineY,
  type ContextAttribution as Attribution,
  type ContextEventLike,
  type ContextFinding,
  type ContextPressureReading,
  type ContextSectionId,
  type ContextTimeline,
  type ContextTimelinePoint,
} from "@reactive-agents/ui-core";
import { contextSeriesColor } from "./context-series.js";
import { DEFAULT_CONTEXT_LABELS, fillLabel, type ContextLabels } from "./context-labels.js";
import { RaButton } from "./primitives.js";
import { withTooltip } from "./Tooltip.js";
import type { TooltipOptions } from "./tooltip-directive.js";
import { componentUid, listenerPresence } from "./utils.js";

const labelsProp = { type: Object as PropType<Partial<ContextLabels> | undefined>, default: undefined };

/**
 * How full the context window is: a percentage and a flat meter, tinted at the two upper levels
 * (the words `high` and `critical` are never colour alone: the percentage is text). Give it
 * `events` (the framework's `ContextPressure` events; it falls back to iteration progress when
 * there are none) or a ready `pressure` reading from ui-core `contextPressureOf`. Draws nothing it
 * was not given.
 */
export const ContextGauge = defineComponent({
  name: "RaContextGauge",
  props: {
    /** Framework events to read the pressure from. */
    events: { type: Array as PropType<readonly ContextEventLike[]>, default: () => [] },
    /** A ready reading; wins over `events`. `null` shows the empty text. */
    pressure: { type: Object as PropType<ContextPressureReading | null | undefined>, default: undefined },
    labels: labelsProp,
  },
  setup(props) {
    return (): VNode => {
      const L = { ...DEFAULT_CONTEXT_LABELS, ...props.labels };
      const reading = props.pressure !== undefined ? props.pressure : contextPressureOf(props.events);
      const pct = Math.max(0, Math.min(100, reading?.utilizationPct ?? 0));
      const tone = reading ? pressureTone(reading.level) : "neutral";
      const title = reading?.isFallback ? L.gaugeProgress : L.gaugeWindow;
      const attrs = { class: "ra-gauge", "data-ra-context-gauge": "", "data-tone": tone };
      if (!reading) return h("section", attrs, [h("h3", L.gaugeWindow), h("p", { class: "ra-gauge-hint", "data-ra-gauge-empty": "" }, L.gaugeEmpty)]);
      return h("section", attrs, [
        h("div", { class: "ra-gauge-row" }, [h("h3", title), h("span", { class: "ra-gauge-v", "data-tone": tone }, `${pct.toFixed(0)}%`)]),
        h(
          "div",
          { class: "ra-gauge-meter", role: "meter", "aria-label": `${title} used`, "aria-valuemin": 0, "aria-valuemax": 100, "aria-valuenow": Math.round(pct), "data-tone": tone },
          [h("i", { style: { width: `${pct}%` } })],
        ),
        h("div", { class: "ra-gauge-row ra-gauge-meta" }, [
          reading.isFallback && reading.tokensUsed === 0 && (reading.maxIterations ?? 0) > 0
            ? h("span", fillLabel(L.gaugeIterationOf, { i: reading.iteration ?? 0, max: reading.maxIterations ?? 0 }))
            : h("span", fillLabel(L.gaugeTokens, { n: reading.tokensUsed.toLocaleString() })),
          reading.tokensAvailable != null
            ? h("span", fillLabel(L.gaugeAvailable, { n: reading.tokensAvailable.toLocaleString() }))
            : reading.isFallback
              ? h("span", L.gaugeFallbackNote)
              : null,
        ]),
      ]);
    };
  },
});

const CHART_W = 300;
const CHART_H = 90;

/**
 * The run's context size per model call as stacked bars (one per main call, each slice a section)
 * against the model's window line. Draws a ui-core `ContextTimeline` and emits `select(callId)` for
 * the bar picked; it keeps no selection of its own beyond what the host passes.
 *
 * Accessible without colour: the figure has a text summary (`describeTimeline`), every bar is a
 * button (Tab, Enter or Space picks it, Left and Right move between bars) named by its iteration,
 * tokens and largest section, every slice carries a `<title>`, the legend names each section, and
 * the caption under the chart says what the picked bar holds.
 *
 * Slots: `legend` (replace the legend; gets the section ids present), `caption` (replace the
 * caption; gets the picked point). Hooks: `data-ra-context-chart`, `data-ra-bar`, `data-section`,
 * `data-selected`.
 */
export const ContextChart = defineComponent({
  name: "RaContextChart",
  props: {
    timeline: { type: Object as PropType<ContextTimeline>, required: true },
    /** The picked call's id, or null for none. */
    selectedId: { type: Number as PropType<number | null>, default: null },
    /** Show the legend under the axis. Default true. */
    legend: { type: Boolean, default: true },
    labels: labelsProp,
  },
  emits: { select: (_callId: number) => true },
  setup(props, { emit, slots }) {
    const uid = componentUid("ra-ctx");
    /** Left and Right move focus between the bars. */
    const onKey = (e: KeyboardEvent, callId: number): void => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        emit("select", callId);
        return;
      }
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      const current = e.currentTarget;
      if (!(current instanceof Element)) return;
      const all = current.parentElement ? Array.from(current.parentElement.querySelectorAll<SVGGElement>("[data-ra-bar]")) : [];
      const next = all[all.indexOf(current as SVGGElement) + (e.key === "ArrowRight" ? 1 : -1)];
      if (next) {
        e.preventDefault();
        next.focus();
      }
    };

    return (): VNode => {
      const L = { ...DEFAULT_CONTEXT_LABELS, ...props.labels };
      const timeline = props.timeline;
      const bars = barLayout(timeline, CHART_W, CHART_H);
      const lineY = windowLineY(timeline, CHART_H);
      const picked = timeline.points.find((p) => p.callId === props.selectedId);
      const present = CONTEXT_SECTION_IDS.filter((id) => timeline.points.some((p) => p.attribution.sections.some((s) => s.id === id && s.tokens > 0)));
      const pointOf = (callId: number): ContextTimelinePoint | undefined => timeline.points.find((p) => p.callId === callId);

      const plot = h(
        "svg",
        { viewBox: `0 0 ${CHART_W} ${CHART_H + 4}`, role: "group", "aria-label": L.chartLabel, "aria-describedby": `${uid}-summary`, preserveAspectRatio: "none", class: "ra-ctx-plot" },
        [
          lineY !== undefined
            ? h("line", { x1: 0, x2: CHART_W, y1: lineY + 0.5, y2: lineY + 0.5, stroke: "var(--ra-fg-subtle)", "stroke-dasharray": "3 3", "stroke-width": 1, "vector-effect": "non-scaling-stroke", "data-ra-window-line": "" })
            : null,
          ...bars.map((b) => {
            const p = pointOf(b.callId);
            const sel = b.callId === props.selectedId;
            return h(
              "g",
              {
                key: b.callId,
                role: "button",
                tabindex: 0,
                class: ["ra-ctx-bar", sel && "ra-sel"],
                "data-ra-bar": "",
                "data-call-id": b.callId,
                "data-selected": sel ? "true" : "false",
                "aria-pressed": sel ? "true" : "false",
                "aria-label": `Iteration ${p?.iteration ?? 0}: ${formatContextTokens(p?.attribution.used ?? 0)} tokens${p?.attribution.top ? `, largest ${p.attribution.top.label.toLowerCase()}` : ""}`,
                onClick: () => emit("select", b.callId),
                onKeydown: (e: KeyboardEvent) => onKey(e, b.callId),
              },
              [
                h("rect", { x: b.x - 2, y: 0, width: b.w + 4, height: CHART_H, fill: "transparent" }),
                ...b.segments.map((s) =>
                  h("rect", { key: s.id, x: b.x, y: s.y, width: b.w, height: Math.max(0.5, s.h), fill: contextSeriesColor(s.id), "data-section": s.id }, [
                    h("title", `${CONTEXT_SECTION_LABELS[s.id]}: ${formatContextTokens(p?.attribution.sections.find((x) => x.id === s.id)?.tokens ?? 0)} tokens`),
                  ]),
                ),
                sel
                  ? h("rect", { x: b.x - 1.5, y: b.top - 1.5, width: b.w + 3, height: CHART_H - b.top + 3, fill: "none", stroke: "var(--ra-fg)", "stroke-width": 1, "vector-effect": "non-scaling-stroke" })
                  : null,
              ],
            );
          }),
        ],
      );

      return h("figure", { class: "ra-ctx-chart", "data-ra-context-chart": "" }, [
        plot,
        h("div", { class: "ra-ctx-axis" }, [
          h("span", `${L.iteration} ${timeline.points[0]?.iteration ?? ""}`),
          h("span", { class: "ra-ctx-win" }, timeline.window !== undefined ? fillLabel(L.windowKnown, { size: formatContextTokens(timeline.window) }) : L.windowUnknown),
          h("span", `${L.iteration} ${timeline.points.at(-1)?.iteration ?? ""}`),
        ]),
        props.legend && present.length > 0
          ? slots.legend
            ? slots.legend(present)
            : h(
                "ul",
                { class: "ra-ctx-legend", "aria-label": "Sections", "data-ra-chart-legend": "" },
                present.map((id) => h("li", { key: id, "data-section": id }, [h("span", { class: "ra-ctx-sw", style: { background: contextSeriesColor(id) }, "aria-hidden": "true" }), CONTEXT_SECTION_LABELS[id]])),
              )
          : null,
        h("p", { id: `${uid}-summary`, class: "ra-sr" }, describeTimeline(timeline)),
        h("figcaption", { class: "ra-ctx-cap", "aria-live": "polite", "data-ra-chart-caption": "" }, slots.caption ? slots.caption(picked) : picked ? describePoint(picked) : undefined),
      ]);
    };
  },
});

const WINDOW_SOURCE = {
  provider: "Window as sent to the provider",
  capability: "Window from the model's capability row",
  declared: "Window you declared on the model",
  inferred: "Window inferred from context pressure",
} as const;
const DONUT_R = 40;

/**
 * One call's context window as a donut, a legend of every section and a table fallback. Draws the
 * ui-core `ContextAttribution` it is given and owns only which slice is highlighted: hovering or
 * focusing a legend row lights its arc. The same numbers are in the table (for screen readers and
 * anyone who would rather read than compare arcs) and in the donut's text alternative, so colour is
 * never the only channel. A badge says whether the numbers are recorded, partly estimated or
 * estimated, and a not-recorded slice says so instead of showing 0.
 *
 * `ranked` orders the legend largest first (empty rows stay last); the default is the stable
 * section order. Slots: `header` (above the donut; gets the attribution). Hooks:
 * `data-ra-context-attribution`, `data-section`, `data-source`.
 */
export const ContextAttribution = defineComponent({
  name: "RaContextAttribution",
  props: {
    attribution: { type: Object as PropType<Attribution>, required: true },
    ranked: { type: Boolean, default: false },
    /** The host's on/off switch for the explanatory tooltips (a user setting, say). Default on. */
    tooltipEnabled: { type: [Boolean, Function] as PropType<boolean | (() => boolean) | undefined>, default: undefined },
    labels: labelsProp,
  },
  setup(props, { slots }) {
    const active = ref<ContextSectionId | null>(null);
    return (): VNode => {
      const L = { ...DEFAULT_CONTEXT_LABELS, ...props.labels };
      const a = props.attribution;
      const tip = (text: string): TooltipOptions => ({ text, ...(props.tooltipEnabled !== undefined ? { enabled: props.tooltipEnabled } : {}) });
      const segments = donutSegments(a.sections, DONUT_R);
      const rows = props.ranked ? [...rankedSections(a), ...a.sections.filter((s) => s.tokens <= 0)] : a.sections;
      const shown = active.value ? a.sections.find((s) => s.id === active.value) : undefined;

      const badge =
        a.basis === "recorded"
          ? withTooltip(h("span", { class: "ra-ctx-badge", "data-tone": "ok", "data-ra-basis": "" }, L.recorded), tip(L.recordedWhy))
          : withTooltip(h("span", { class: "ra-ctx-badge", "data-tone": "warn", "data-ra-basis": "" }, a.basis === "mixed" ? L.partlyEstimated : L.estimated), tip(a.basis === "mixed" ? L.mixedWhy : L.estimatedWhy));
      const top = h("div", { class: "ra-ctx-top" }, [
        badge,
        a.reportedIn !== undefined && a.usedSource === "recorded" ? h("span", { class: "ra-ctx-note" }, `Provider reported ${a.reportedIn.toLocaleString()} input tokens`) : null,
        a.cachedIn !== undefined
          ? h("span", { class: "ra-ctx-note", "data-ra-cached": "" }, `${a.cachedIn.toLocaleString()} cached${a.reportedIn ? ` (${formatShare(a.cachedIn / a.reportedIn)})` : ""}`)
          : null,
        a.window !== undefined && a.windowSource ? h("span", { class: "ra-ctx-note", "data-ra-window-source": "" }, WINDOW_SOURCE[a.windowSource]) : null,
      ]);

      const body: (VNode | null)[] =
        a.total === 0
          ? [h("p", { class: "ra-ctx-note", "data-ra-empty": "" }, L.nothingAttributed)]
          : [
              h("div", { class: "ra-ctx-body" }, [
                h("svg", { class: "ra-ctx-donut", viewBox: "0 0 100 100", role: "img", "aria-label": describeAttribution(a) }, [
                  h("circle", { cx: 50, cy: 50, r: DONUT_R, fill: "none", stroke: "var(--ra-border)", "stroke-width": 12 }),
                  ...segments.map((seg) =>
                    h("circle", {
                      key: seg.id,
                      cx: 50,
                      cy: 50,
                      r: DONUT_R,
                      fill: "none",
                      stroke: contextSeriesColor(seg.id),
                      "stroke-width": active.value === seg.id ? 15 : 12,
                      "stroke-dasharray": seg.dasharray,
                      "stroke-dashoffset": seg.dashoffset,
                      transform: "rotate(-90 50 50)",
                      opacity: active.value && active.value !== seg.id ? 0.35 : 1,
                      "data-section": seg.id,
                    }),
                  ),
                  h("text", { x: 50, y: 49, "text-anchor": "middle", class: "ra-ctx-big" }, formatContextTokens(shown ? shown.tokens : a.total)),
                  h(
                    "text",
                    { x: 50, y: 61, "text-anchor": "middle", class: "ra-ctx-small" },
                    shown ? `${formatShare(shown.share)} of call` : a.windowShare !== undefined ? `${formatShare(a.windowShare)} of window` : "tokens",
                  ),
                ]),
                h(
                  "ul",
                  { class: "ra-ctx-rows" },
                  rows.map((s) =>
                    h("li", { key: s.id, "data-section": s.id, "data-source": s.source }, [
                      h(
                        "button",
                        {
                          type: "button",
                          class: ["ra-ctx-row", s.tokens === 0 && "ra-dim"],
                          onMouseenter: () => (active.value = s.tokens > 0 ? s.id : null),
                          onMouseleave: () => (active.value = null),
                          onFocus: () => (active.value = s.tokens > 0 ? s.id : null),
                          onBlur: () => (active.value = null),
                          "aria-label": `${s.label}: ${s.source === "not-recorded" ? L.notRecorded : `${formatContextTokens(s.tokens)} tokens, ${formatShare(s.share)}`}`,
                        },
                        [
                          h("span", { class: ["ra-ctx-sw", s.tokens === 0 && "ra-ghost"], style: { background: s.tokens > 0 ? contextSeriesColor(s.id) : "transparent" } }),
                          h("span", { class: "ra-ctx-lab" }, s.label),
                          s.source === "not-recorded"
                            ? withTooltip(h("span", { class: "ra-ctx-val ra-nr" }, L.notRecorded), tip(s.note ?? L.notRecordedWhy))
                            : h("span", { class: "ra-ctx-val" }, [
                                `${s.clipped ? "≥ " : a.basis === "mixed" && s.source === "estimated" ? "~" : ""}${formatContextTokens(s.tokens)} `,
                                h("span", { class: "ra-ctx-pc" }, formatShare(s.share)),
                              ]),
                        ],
                      ),
                    ]),
                  ),
                ),
              ]),
              h("details", { class: "ra-ctx-tbl" }, [
                h("summary", L.showTable),
                h("table", [
                  h("caption", { class: "ra-sr" }, L.tableCaption),
                  h("thead", [h("tr", [h("th", { scope: "col" }, "Section"), h("th", { scope: "col" }, "Tokens"), h("th", { scope: "col" }, "Share"), h("th", { scope: "col" }, "Source")])]),
                  h(
                    "tbody",
                    rows.map((s) =>
                      h("tr", { key: s.id }, [
                        h("th", { scope: "row" }, s.label),
                        h("td", `${s.clipped ? "≥ " : ""}${s.tokens.toLocaleString()}`),
                        h("td", formatShare(s.share)),
                        h("td", s.source === "not-recorded" ? L.notRecorded : s.source),
                      ]),
                    ),
                  ),
                ]),
              ]),
            ];

      return h("div", { class: "ra-ctx-attr", "data-ra-context-attribution": "", "data-basis": a.basis }, [slots.header?.(a), top, ...body]);
    };
  },
});

/**
 * What is worth knowing about the run's context: pressure near the window, repeated tool results,
 * one result dominating, a clipped prompt. Inline callouts (no dismiss: they describe the record,
 * which does not change), each with an action that hands the finding to the host (the `inspect`
 * event, usually "open the call"). The severity is a word, never colour alone. A long run can carry
 * dozens of repeats, so only the worst `limit` show and the rest sit behind a disclosure. Draws the
 * ui-core `ContextFinding[]` it is given. The action shows only when an `inspect` listener is
 * attached.
 *
 * Hooks: `data-ra-context-findings`, `data-severity`, `data-rule`.
 */
export const ContextFindings = defineComponent({
  name: "RaContextFindings",
  props: {
    findings: { type: Array as PropType<readonly ContextFinding[]>, required: true },
    /** How many show before the disclosure. Default 5. */
    limit: { type: Number, default: 5 },
    labels: labelsProp,
  },
  emits: { inspect: (_finding: ContextFinding) => true },
  // Two roots (the list and the disclosure button): the class goes to the list, as in the Svelte block.
  inheritAttrs: false,
  setup(props, { emit, attrs }) {
    const has = listenerPresence();
    const all = ref(false);
    return (): (VNode | null)[] | null => {
      if (props.findings.length === 0) return null;
      const L = { ...DEFAULT_CONTEXT_LABELS, ...props.labels };
      const canInspect = has("inspect");
      const visible = all.value ? props.findings : props.findings.slice(0, props.limit);
      const word = (s: ContextFinding["severity"]): string => (s === "critical" ? L.critical : s === "warn" ? L.warning : L.note);
      return [
        h(
          "ul",
          { class: ["ra-fs", attrs.class], "data-ra-context-findings": "", "aria-label": L.findingsLabel },
          visible.map((f) =>
            h("li", { key: f.id, class: "ra-fs-f", "data-severity": f.severity, "data-rule": f.rule }, [
              h("span", { class: "ra-fs-sev" }, word(f.severity)),
              h("span", { class: "ra-fs-msg" }, f.message),
              canInspect ? h(RaButton, { size: "sm", variant: "ghost", onClick: () => emit("inspect", f) }, () => L.inspect) : null,
            ]),
          ),
        ),
        props.findings.length > props.limit
          ? h(RaButton, { size: "sm", variant: "ghost", "aria-expanded": all.value ? "true" : "false", onClick: () => (all.value = !all.value) }, () =>
              all.value ? L.showFewer : fillLabel(L.showAll, { n: props.findings.length }),
            )
          : null,
      ];
    };
  },
});
