export type Tab = "routes" | "bathymetry" | "chokepoints";
/** Tabs plus the Live Vessel Overview entry view (reached on load and via the logo). */
export type View = Tab | "live-overview";

export const TABS: { id: Tab; label: string }[] = [
  { id: "routes", label: "Safe Routes" },
  { id: "bathymetry", label: "Bathymetry Gaps" },
  { id: "chokepoints", label: "Choke Points" },
];

/** Categorical (dark-surface steps). Capped at 3 hues + neutral "other" for scatter readability. */
export const VESSEL_COLORS = {
  container: { label: "Container", hex: "#338ced", rgb: [51, 140, 237] as [number, number, number] },
  tanker: { label: "Tanker / LNG", hex: "#e76624", rgb: [231, 102, 36] as [number, number, number] },
  bulk: { label: "Bulk", hex: "#00a888", rgb: [0, 168, 136] as [number, number, number] },
  other: { label: "Other", hex: "#9c9c9c", rgb: [156, 156, 156] as [number, number, number] },
};
export type VesselClass = keyof typeof VESSEL_COLORS;

export function vesselClass(type: string): VesselClass {
  const t = type.toLowerCase();
  if (t.includes("container")) return "container";
  if (t.includes("tanker") || t.includes("lng")) return "tanker";
  if (t.includes("bulk")) return "bulk";
  return "other";
}

/** Status palette (reserved for state; always shown with a label). */
export type Tier = "critical" | "serious" | "warning" | "good";
export const TIER_HEX: Record<Tier, string> = { critical: "#dc3c3d", serious: "#f18a59", warning: "#fbb315", good: "#0aac23" };
export const TIER_RGB: Record<Tier, [number, number, number]> = {
  critical: [220, 60, 61],
  serious: [241, 138, 89],
  warning: [251, 179, 21],
  good: [10, 172, 35],
};
export const TIER_LABEL: Record<Tier, string> = { critical: "Critical", serious: "High", warning: "Elevated", good: "Moderate" };

export function vulnTier(score: number): Tier {
  return score >= 65 ? "critical" : score >= 50 ? "serious" : score >= 35 ? "warning" : "good";
}
