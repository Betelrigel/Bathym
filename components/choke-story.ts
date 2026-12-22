/**
 * All the words in the Choke Points tab, written for people who have never thought about shipping.
 * Edit copy here; the layout lives in ChokeStory.tsx. Numbers are never typed into this file:
 * ship counts and detour times come from the data, so the story stays true when the data refreshes.
 */
import type { Tier } from "./theme";

export const STORY = {
  title: "The ocean's shortcuts",
  paragraphs: [
    "Your morning coffee. Your phone charger. The sneakers by the door, the oil in the pan, the fuel in the tank. There's a good chance most of it crossed an ocean to reach you.",
    "Ships don't just wander across open water. They follow invisible highways, and those highways squeeze through a few narrow shortcuts between continents and islands, like the Suez Canal and the Strait of Malacca.",
    "Now picture a city with only one bridge, and a truck breaks down on it. When a sea shortcut jams, ships have to wait or go the long way round, which can add days or even weeks. Deliveries run late, shipping costs more, and sooner or later so do the things you buy.",
    "The map shows eight of these shortcuts. Pick one, see what passes through it, then jam it and watch where the ships go.",
  ],
};

export const UI = {
  pick: "Pick a shortcut",
  back: "← All shortcuts",
  carries: "What comes through here",
  busy: "How busy is it lately?",
  whatIf: "What if this shortcut closes?",
  whatIfHint: "We'll take one example trip and show you how it changes.",
  jam: "Simulate a jam",
  jamming: "Finding another way…",
  clear: "Clear the jam",
  usual: "Usual way",
  long: "The long way round",
  noWay: "No other way by sea",
  failed: "We couldn't work out that trip just now. Please try again.",
  curious: "For the curious: numbers and sources",
};

/** How much a closure would hurt. Replaces the 0-100 score on cards; the score is kept in the details. */
export const TROUBLE: Record<Tier, string> = {
  critical: "Huge trouble if it closes",
  serious: "Big trouble if it closes",
  warning: "Some trouble if it closes",
  good: "Easier to work around",
};

export const LEGEND = {
  title: "What you're seeing",
  lanes: { label: "Ocean highways", text: "The brighter the glow, the more ships we'd expect there." },
  shortcuts: { label: "Narrow shortcuts", text: "Bigger circle, more routes rely on it. Click one to explore." },
  colors: "If it closes",
  colorLabels: { good: "Easier", warning: "Some trouble", serious: "Big", critical: "Huge" } as Record<Tier, string>,
  usual: { label: "Usual way", text: "How the trip normally goes." },
  long: { label: "The long way round", text: "Where ships go if the shortcut is shut." },
};

export interface CorridorStory {
  tagline: string;
  about: string;
  goods: string[];
  wayRound: string;
  /** One relatable trip that really uses this shortcut. `from`/`to` are port names the router knows. */
  trip: { from: string; to: string; fromLabel: string; toLabel: string };
}

export const CORRIDORS: Record<string, CorridorStory> = {
  malacca: {
    tagline: "Asia's busiest front door",
    about: "A slim stretch of sea between Malaysia, Singapore and Indonesia. At its tightest, you could cycle across the gap in about ten minutes.",
    goods: ["Phones and laptops", "Clothes and shoes", "Fuel for East Asia"],
    wayRound: "There are other gaps between Indonesia's islands, so ships can slip around. It's a nuisance more than a disaster.",
    trip: { from: "Shanghai", to: "Rotterdam", fromLabel: "Shanghai", toLabel: "Rotterdam" },
  },
  hormuz: {
    tagline: "The world's fuel tap",
    about: "The only way in or out of the Gulf by sea. About a fifth of the world's oil normally starts its journey here.",
    goods: ["Fuel for cars and planes", "Gas for cooking and heating", "Fertiliser that helps grow food"],
    wayRound: "There is no way round. Some oil can travel by pipeline across the desert, but nowhere near all of it.",
    trip: { from: "Jebel Ali", to: "Shanghai", fromLabel: "Dubai", toLabel: "Shanghai" },
  },
  bab_el_mandeb: {
    tagline: "The gateway to the Red Sea",
    about: "Its name is Arabic for “Gate of Tears”. Ships heading for the Suez Canal from Asia have to pass through here first.",
    goods: ["Clothes, toys and gadgets", "Fuel for Europe", "Grain for East Africa"],
    wayRound: "Ships have to sail all the way around the bottom of Africa.",
    trip: { from: "Singapore", to: "Rotterdam", fromLabel: "Singapore", toLabel: "Rotterdam" },
  },
  suez: {
    tagline: "The shortcut people dug by hand and machine",
    about: "A canal through the Egyptian desert that links Asia and Europe, so ships don't have to circle Africa.",
    goods: ["Clothes, furniture and electronics", "Fuel", "Wheat and corn"],
    wayRound: "Ships have to sail all the way around the bottom of Africa, just as they did before the canal opened in 1869.",
    trip: { from: "Mumbai", to: "Rotterdam", fromLabel: "Mumbai", toLabel: "Rotterdam" },
  },
  panama: {
    tagline: "A water staircase between two oceans",
    about: "Giant locks lift ships up and over Panama, then lower them down the other side.",
    goods: ["Toys and gadgets for the US East Coast", "Soybeans and grain", "Cooking gas for Asia"],
    wayRound: "Ships go around the tip of South America, or cross the world in the other direction. Some cargo can switch to trains.",
    trip: { from: "Shanghai", to: "New York", fromLabel: "Shanghai", toLabel: "New York" },
  },
  turkish_straits: {
    tagline: "The Black Sea's only way out",
    about: "Cargo ships glide right through the middle of Istanbul, past homes and cafés.",
    goods: ["Wheat for bread", "Sunflower oil for cooking", "Fuel and steel"],
    wayRound: "There is no way round. If it shuts, ships in the Black Sea are stuck there.",
    trip: { from: "Constanta", to: "Alexandria", fromLabel: "Constanța, Romania", toLabel: "Alexandria, Egypt" },
  },
  gibraltar: {
    tagline: "Where Europe almost touches Africa",
    about: "The western door of the Mediterranean. On a clear day you can see one continent from the other.",
    goods: ["Everyday goods in containers", "Fuel", "Cargo hopping between European ports"],
    wayRound: "Northern Europe and the Mediterranean are neighbours, but without this door ships would have to loop around Africa to get from one to the other.",
    trip: { from: "Rotterdam", to: "Piraeus", fromLabel: "Rotterdam", toLabel: "Athens" },
  },
  dover: {
    tagline: "The busy lane between England and France",
    about: "Ferries cross one way while giant cargo ships stream past the other, headed for northern Europe's biggest ports.",
    goods: ["Lorries on ferries", "Online orders and shop stock", "Goods for northern Europe"],
    wayRound: "Ships can go over the top of Scotland instead. It's longer, and often rougher, but it works.",
    trip: { from: "Shanghai", to: "Rotterdam", fromLabel: "Shanghai", toLabel: "Rotterdam" },
  },
};

const perDay = (n: number) => (n < 1 ? "less than 1" : `${Math.round(n)}`);

/** "About 2 ships a day, down from 65 a year ago." */
export function busyLine(now: number, yearAgo: number | null | undefined, changePct: number | null) {
  const n = perDay(now);
  const ships = n === "1" || n === "less than 1" ? "ship" : "ships";
  if (changePct == null || yearAgo == null) return { mood: "Ships a day lately", line: `About ${n} ${ships} a day.` };
  const y = perDay(yearAgo);
  if (changePct <= -50) return { mood: "Far quieter than usual", line: `About ${n} ${ships} a day, down from ${y} a year ago.` };
  if (changePct <= -10) return { mood: "Quieter than usual", line: `About ${n} ${ships} a day, down from ${y} a year ago.` };
  if (changePct >= 10) return { mood: "Busier than usual", line: `About ${n} ${ships} a day, up from ${y} a year ago.` };
  return { mood: "About as busy as usual", line: `About ${n} ${ships} a day, much like a year ago.` };
}

/** What a detour means for ordinary people, scaled to how long it really is. */
export function jamOutcome(extraDays: number | null) {
  if (extraDays == null)
    return { headline: "Ships would be stuck.", meaning: "Cargo has to wait until the shortcut reopens. Shelves can run low and prices can jump." };
  const d = Math.round(extraDays);
  const headline = d < 1 ? "Less than a day longer." : `About ${d} extra day${d === 1 ? "" : "s"} at sea.`;
  if (extraDays >= 10) return { headline, meaning: "That means late deliveries, a lot more fuel and bigger shipping bills. Sooner or later, some of that shows up in the price of everyday things." };
  if (extraDays >= 4) return { headline, meaning: "Deliveries slip and shipping costs more. If it lasted, you might notice it in the shops." };
  return { headline, meaning: "Most deliveries would turn up a little late. You might never notice." };
}
