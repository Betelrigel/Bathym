"use client";

/** Choke Points tab: a short story, a card per shortcut, and a "Simulate a jam" switch. Copy: choke-story.ts. */
import { useEffect, useRef, useState } from "react";
import { api, type ChokeAnalysis, type ChokeList, type RouteOk } from "@/lib/api";
import { CORRIDORS, LEGEND, STORY, TROUBLE, UI, busyLine, jamOutcome } from "./choke-story";
import { Button, Section, Sparkline } from "./panels";
import { TIER_HEX, vulnTier, type Tier } from "./theme";

export type Simulation = { baseline: RouteOk | null; detour: RouteOk | null; lane: string };

const shortName = (name: string) => name.replace(/ \(.*\)/, "");
const niceDate = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });

function Trouble({ score }: { score: number }) {
  const t = vulnTier(score);
  return (
    <span className="inline-flex items-center gap-1.5 text-[12px] text-ink-2">
      <i className="inline-block h-2 w-2 shrink-0 rounded-full" style={{ background: TIER_HEX[t] }} />
      {TROUBLE[t]}
    </span>
  );
}

export function ChokePanel(p: {
  corridors: ChokeList["corridors"];
  selected: string | null;
  analysis: ChokeAnalysis | null;
  simulation: Simulation | null;
  onSelect: (id: string) => void;
  onBack: () => void;
  onSimulate: (s: Simulation | null) => void;
}) {
  const a = p.selected && p.analysis?.id === p.selected ? p.analysis : null;
  if (a) return <Shortcut key={a.id} a={a} simulation={p.simulation} onBack={p.onBack} onSimulate={p.onSimulate} />;

  const sorted = [...p.corridors].sort((x, y) => y.vulnerability - x.vulnerability);
  return (
    <div>
      <h2 className="text-xl font-semibold tracking-tight">{STORY.title}</h2>
      <div className="mt-3 space-y-3 text-[14px] leading-relaxed text-ink-2">
        {STORY.paragraphs.map((t, i) => (
          <p key={i} className={i === 0 ? "text-[15px] text-ink" : undefined}>{t}</p>
        ))}
      </div>

      <Section title={UI.pick}>
        <ul className="space-y-1.5">
          {sorted.map((c) => (
            <li key={c.id}>
              <button onClick={() => p.onSelect(c.id)} className="w-full rounded-xl bg-white/[0.03] p-3 text-left transition hover:bg-white/[0.07]">
                <span className="block text-sm font-medium">{shortName(c.name)}</span>
                {CORRIDORS[c.id] && <span className="mt-0.5 block text-[13px] text-ink-2">{CORRIDORS[c.id].tagline}</span>}
                <span className="mt-2 block"><Trouble score={c.vulnerability} /></span>
              </button>
            </li>
          ))}
        </ul>
      </Section>
    </div>
  );
}

function Shortcut({ a, simulation, onBack, onSimulate }: {
  a: ChokeAnalysis;
  simulation: Simulation | null;
  onBack: () => void;
  onSimulate: (s: Simulation | null) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const story = CORRIDORS[a.id];
  const lt = a.live_transits;
  const busyNow = lt?.avg_daily_30d != null && busyLine(lt.avg_daily_30d, lt.avg_daily_30d_year_ago, lt.change_vs_year_ago_pct);

  const jam = async () => {
    if (!story) return;
    setBusy(true);
    setError(false);
    const { from, to, fromLabel, toLabel } = story.trip;
    try {
      const [baseline, detour] = await Promise.all([
        api.route({ origin: from, destination: to }),
        api.route({ origin: from, destination: to, avoid_corridors: [a.id] }),
      ]);
      if (!mounted.current) return; // the visitor moved on to another shortcut
      if (!baseline.ok) throw new Error("no baseline");
      onSimulate({ baseline, detour: detour.ok ? detour : null, lane: `${fromLabel} to ${toLabel}` });
    } catch {
      if (mounted.current) setError(true);
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const usualDays = simulation?.baseline?.est_days ?? null;
  const longDays = simulation?.detour?.est_days ?? null;
  // subtract the rounded days, so the headline always matches the two numbers shown under it
  const outcome = simulation && jamOutcome(longDays != null && usualDays != null ? Math.round(longDays) - Math.round(usualDays) : null);

  return (
    <div>
      <button onClick={onBack} className="mb-3 text-sm text-ink-2 hover:text-ink">{UI.back}</button>
      <h2 className="text-xl font-semibold tracking-tight">{shortName(a.name)}</h2>
      {story && (
        <>
          <p className="mt-0.5 text-[15px] text-ink">{story.tagline}</p>
          <p className="mt-2 text-[14px] leading-relaxed text-ink-2">{story.about}</p>
        </>
      )}
      <p className="mt-2"><Trouble score={a.vulnerability.score} /></p>

      {story && (
        <Section title={UI.carries}>
          <ul className="space-y-1 text-[14px]">
            {story.goods.map((g) => (
              <li key={g} className="flex gap-2"><span aria-hidden className="text-ink-3">•</span>{g}</li>
            ))}
          </ul>
        </Section>
      )}

      {lt && busyNow && (
        <Section title={UI.busy}>
          <p className="text-[15px] font-medium">{busyNow.mood}</p>
          <p className="mb-2 text-[14px] text-ink-2">{busyNow.line}</p>
          <Sparkline data={lt.series_90d} xLabel="day" yLabel="Ships that day" color="#338ced" formatX={(x) => niceDate(String(x))} />
          <p className="mt-1 text-[12px] text-ink-2">Ships counted each day, up to {niceDate(lt.latest_date)}.</p>
        </Section>
      )}

      {story && (
        <Section title={UI.whatIf}>
          {!simulation && <p className="mb-3 text-[14px] leading-relaxed text-ink-2">{UI.whatIfHint}</p>}
          <div aria-live="polite">
            {simulation && outcome && usualDays != null && (
              <div className="mb-3">
                <p className="text-lg font-semibold">{outcome.headline}</p>
                <p className="mt-1 text-[13px] text-ink-2">{simulation.lane}</p>
                <dl className="mt-2 space-y-2 text-[13px]">
                  <TripBar label={UI.usual} days={usualDays} max={Math.max(usualDays, longDays ?? 0)} color="#93a1b3" />
                  {longDays != null ? (
                    <TripBar label={UI.long} days={longDays} max={Math.max(usualDays, longDays)} color="#e76624" />
                  ) : (
                    <div className="flex justify-between"><dt>{UI.long}</dt><dd className="text-ink-2">{UI.noWay}</dd></div>
                  )}
                </dl>
                <p className="mt-3 text-[14px] leading-relaxed">{story.wayRound}</p>
                <p className="mt-2 text-[14px] leading-relaxed text-ink-2">{outcome.meaning}</p>
              </div>
            )}
            {error && <p className="mb-3 text-[13px] text-[#f18a59]">{UI.failed}</p>}
          </div>
          <Button variant={simulation ? "ghost" : "primary"} onClick={simulation ? () => onSimulate(null) : jam} disabled={busy}>
            {busy ? UI.jamming : simulation ? UI.clear : UI.jam}
          </Button>
        </Section>
      )}

      <Details a={a} />
    </div>
  );
}

function TripBar({ label, days, max, color }: { label: string; days: number; max: number; color: string }) {
  const d = Math.max(1, Math.round(days));
  return (
    <div>
      <div className="flex justify-between"><dt>{label}</dt><dd className="tabular">{d} day{d === 1 ? "" : "s"}</dd></div>
      <div className="mt-1 h-1.5 rounded-full" style={{ width: `${Math.max(3, (days / max) * 100)}%`, background: color }} />
    </div>
  );
}

/** Everything the story leaves out, for anyone who wants to check it. */
function Details({ a }: { a: ChokeAnalysis }) {
  const comp = a.vulnerability.components;
  const factors: [string, number][] = [
    ["How many routes use it", comp.centrality],
    ["How long the way round is", comp.detour_penalty],
    ["No other way by sea", comp.no_alternative],
    ["How disrupted it is now", comp.live_disruption],
  ];
  return (
    <details className="mt-6 border-t border-white/10 pt-3 text-[12px] text-ink-2">
      <summary className="cursor-pointer text-[13px] hover:text-ink">{UI.curious}</summary>
      <p className="mt-3">Trouble score: <span className="tabular text-ink">{a.vulnerability.score} out of 100</span>. It blends four things, each from 0 to 1:</p>
      <dl className="mt-1 space-y-0.5">
        {factors.map(([k, v]) => (
          <div key={k} className="flex justify-between"><dt>{k}</dt><dd className="tabular">{v.toFixed(2)}</dd></div>
        ))}
      </dl>
      <p className="mt-3">Narrowest point: about {a.min_width_km} km. {a.closure_simulation.headline}</p>
      {a.closure_simulation.top_rerouted.length > 0 && (
        <table className="tabular mt-2 w-full">
          <thead><tr className="text-left"><th className="font-normal">Trips hit hardest</th><th className="text-right font-normal">Extra days</th></tr></thead>
          <tbody>
            {a.closure_simulation.top_rerouted.slice(0, 5).map((l) => (
              <tr key={l.lane} className="border-t border-white/5"><td className="py-1 pr-2">{l.lane}</td><td className="py-1 text-right">{l.extra_days}</td></tr>
            ))}
          </tbody>
        </table>
      )}
      <p className="mt-3 text-ink">Main cargo</p>
      <ul className="mt-1 space-y-1">
        {a.commodities.map((c) => <li key={c.name}>{c.name}: {c.note}</li>)}
      </ul>
      <p className="mt-3 text-ink">Countries that rely on it</p>
      <p className="mt-1">{a.exposed_economies.map((e) => e.country ?? e.iso3).join(", ")}</p>
      <p className="mt-3 leading-relaxed">
        Ship counts are real (IMF PortWatch). Detours, trip times and the glowing highways are our own estimates, assuming ships sail at 14 knots without stopping. Sources: {a.sources.join("; ")}.
      </p>
    </details>
  );
}

/** Plain-words map key, shown on the map while the Choke Points tab is open. */
export function ChokeLegend({ jammed, hasDetour }: { jammed: boolean; hasDetour: boolean }) {
  return (
    <details open className="glass absolute bottom-6 left-4 z-10 hidden w-[270px] rounded-2xl px-4 py-3 text-[12px] shadow-2xl shadow-black/50 md:block">
      <summary className="cursor-pointer text-[13px] font-medium">{LEGEND.title}</summary>
      <ul className="mt-2.5 space-y-2">
        {jammed ? (
          <>
            <Key swatch={<i className="block h-0.5 w-5 bg-[#93a1b3]" />} {...LEGEND.usual} />
            {hasDetour && <Key swatch={<i className="block h-1 w-5 rounded-full bg-[#e76624]" />} {...LEGEND.long} />}
          </>
        ) : (
          <Key swatch={<i className="block h-2 w-5 rounded-full bg-gradient-to-r from-[#245aaa]/40 to-[#6ac8ff]" />} {...LEGEND.lanes} />
        )}
        <Key swatch={<i className="block h-3.5 w-3.5 rounded-full border-2 border-ink-2" />} {...LEGEND.shortcuts} />
      </ul>
      <p className="mt-2.5 text-ink-2">{LEGEND.colors}</p>
      <ul className="mt-1 flex flex-wrap gap-x-3 gap-y-1">
        {(["good", "warning", "serious", "critical"] as Tier[]).map((t) => (
          <li key={t} className="flex items-center gap-1.5"><i className="block h-2 w-2 rounded-full" style={{ background: TIER_HEX[t] }} />{LEGEND.colorLabels[t]}</li>
        ))}
      </ul>
    </details>
  );
}

function Key({ swatch, label, text }: { swatch: React.ReactNode; label: string; text: string }) {
  return (
    <li className="flex gap-2.5">
      <span aria-hidden className="flex h-[18px] w-5 shrink-0 items-center justify-center">{swatch}</span>
      <span><span className="font-medium">{label}.</span> <span className="text-ink-2">{text}</span></span>
    </li>
  );
}
