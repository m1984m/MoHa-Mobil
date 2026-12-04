import { writable } from 'svelte/store';

export type SavedPlace = { lat: number; lon: number; name: string };
/**
 * Čas shranjene poti (Matej 4.12.2026: shranil pot za jutri, kartica je kazala naslednji
 * odhod). Brez tega polja pot vedno išče naslednji možen odhod.
 */
export type SavedWhen = {
  /** 'once' = samo ta odhod (izbrani dan), 'daily' = vsak dan ob tej uri. */
  repeat: 'once' | 'daily';
  timeMode: 'depart' | 'arrive';
  /** »HH:MM« po uri Maribora. */
  time: string;
  /** Način iz načrtovalnika (Vse, Avtobus, Vlak, Bus + vlak). */
  mode?: 'all' | 'bus' | 'rail' | 'busRail';
  /** once: dan odhoda kot 20261205. */
  day?: number;
  /** once: najpoznejši prvi odhod med predlogi (sekunde od polnoči dneva `day`); po njem je pot mimo. */
  untilSec?: number;
};
export type SavedRoute = {
  id: string;
  label: string;     // "Dom → Služba"
  from: SavedPlace;
  to: SavedPlace;
  createdAt: number;
  when?: SavedWhen;
};

const KEY = 'mm.savedRoutes.v1';

// Schema guard: pokvarjen element (ročna manipulacija, bodoča sprememba sheme)
// bi sicer sesul render PlannerModal/MapScreen ob prvem branju r.from.name.
function okPlace(p: any): p is SavedPlace {
  return !!p && typeof p.name === 'string' && Number.isFinite(p.lat) && Number.isFinite(p.lon);
}

const MODES = ['all', 'bus', 'rail', 'busRail'];
function okWhen(w: any): w is SavedWhen {
  return !!w && (w.repeat === 'once' || w.repeat === 'daily')
    && (w.timeMode === 'depart' || w.timeMode === 'arrive')
    && typeof w.time === 'string' && /^([01]?\d|2[0-3]):[0-5]\d$/.test(w.time)
    && (w.mode === undefined || MODES.includes(w.mode))
    && (w.repeat === 'daily' || Number.isInteger(w.day))
    && (w.untilSec === undefined || Number.isFinite(w.untilSec));
}

function load(): SavedRoute[] {
  try {
    const s = localStorage.getItem(KEY);
    if (!s) return [];
    const arr = JSON.parse(s);
    if (!Array.isArray(arr)) return [];
    return arr
      .filter((r: any) => r && typeof r.id === 'string' && okPlace(r.from) && okPlace(r.to))
      // Pokvarjen čas ne pokvari poti: ostane kot »naslednji odhod«.
      .map((r: any) => (r.when === undefined || okWhen(r.when) ? r : { ...r, when: undefined }));
  } catch { return []; }
}

function save(routes: SavedRoute[]) {
  try { localStorage.setItem(KEY, JSON.stringify(routes)); } catch {}
}

function genId(): string {
  try {
    const c: any = (globalThis as any).crypto;
    if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  } catch {}
  return `r_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function create() {
  const { subscribe, update, set } = writable<SavedRoute[]>(load());
  return {
    subscribe,
    add(r: Omit<SavedRoute, 'id' | 'createdAt'>) {
      update(list => {
        const next = [...list, { ...r, id: genId(), createdAt: Date.now() }];
        save(next);
        return next;
      });
    },
    remove(id: string) {
      update(list => {
        const next = list.filter(r => r.id !== id);
        save(next);
        return next;
      });
    },
    rename(id: string, label: string) {
      update(list => {
        const next = list.map(r => r.id === id ? { ...r, label } : r);
        save(next);
        return next;
      });
    },
    clear() { set([]); save([]); },
  };
}

export const savedRoutes = create();
