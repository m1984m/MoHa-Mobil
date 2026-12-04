// Kartica »Odhod čez X min«: za shranjeno pot (navadni pogled) ali shranjen kraj
// (preprost pogled) pokaže naslednji avtobus, zamudo v živo in kdaj je treba od doma.
// Osnutek in pravila: projekti/aplikacija_Mobilnost_Maas/osnutek_odhod_cez/odhod_cez.html
//
// Pot računa isti planTrip kot načrtovalnik (naložen šele ob prvem klicu, da ne gre v
// začetni paket), zamudo pa GetArrivalsForStopPoint za postajališče vstopa.
import { dist, upcomingDepartures, type GTFS } from './gtfs';
import { EXT } from './ijppInfo';
import { fetchArrivalsForStopPoint } from './realtime';
import { nowMb, nowSecMb } from './clock';
import { fmtClock, fmtDayOffset } from './time';
import { tr } from './i18n';
import type { BusLeg, Plan } from './planner';
import type { Place, TimeMode, TripResult } from './planTrip';
import type { SavedWhen } from './savedRoutes';

type Pt = { lat: number; lon: number };

// Komponenta kartice se naloži šele, ko je shranjena pot ali kraj (ni v začetnem paketu).
let cardMod: Promise<any> | null = null;
export function loadCommuteCard(): Promise<any> {
  if (!cardMod) {
    cardMod = import('./ui/CommuteCard.svelte').then(m => m.default)
      .catch(e => { cardMod = null; throw e; });
  }
  return cardMod;
}

/** Preprost pogled: doma = do te razdalje od shranjenega doma. */
export const COMMUTE_NEAR_M = 800;
/** Rezerva pri »Pojdi čez«: odhod − hoja − ena minuta. */
export const LEAVE_BUFFER_SEC = 60;
/** Odhod dlje od tega ni »naslednji avtobus« (ponoči, pozno zvečer) — kartice ni. */
export const COMMUTE_MAX_AHEAD_SEC = 2 * 3600;

/**
 * Shranjena pot z začetkom najbližje legi (zjutraj Dom → Služba, popoldne obratno), na
 * kateri koli razdalji (Matej 4.12.2026: kartica naj bo vedno, ne samo do 800 m);
 * brez lege prva shranjena.
 */
export function pickByStart<T extends { from: Pt }>(list: T[], origin: Pt, hasGeo: boolean): T | null {
  if (list.length === 0) return null;
  if (!hasGeo) return list[0];
  let best: T | null = null;
  let bestD = Infinity;
  for (const r of list) {
    const d = dist(origin, r.from);
    if (d < bestD) { bestD = d; best = r; }
  }
  return best;
}

/** Preprost pogled: od drugod domov; doma do prvega shranjenega kraja. Brez lege nič. */
export function pickSimpleTarget<P extends Pt>(home: P | null, others: P[], origin: Pt, hasGeo: boolean): P | null {
  if (!hasGeo || !home) return null;
  if (dist(origin, home) > COMMUTE_NEAR_M) return home;
  return others[0] ?? null;
}

/** »Vsak dan ob 7:30«: vožnja po tej uri šteje za današnjo, če odpelje največ toliko pozneje. */
export const DAILY_LATE_SEC = 3600;
/** »Samo ta odhod« je mimo toliko po zadnjem prvem odhodu med predlogi. */
export const ONCE_GRACE_SEC = 5 * 60;

const DAY = 86_400;
const hmSec = (s: string): number => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(s);
  return m ? +m[1] * 3600 + +m[2] * 60 : 0;
};
/** Dan kot 20261205 iz datuma po uri Maribora. */
export function dayNum(d: Date): number {
  return d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate();
}
/** Dni od `a` do `b` (oba 20261205), lahko negativno. */
export function dayDiff(a: number, b: number): number {
  const u = (x: number) => Date.UTC(Math.floor(x / 10000), Math.floor(x / 100) % 100 - 1, x % 100);
  return Math.round((u(b) - u(a)) / DAY / 1000);
}

/** En poskus iskanja za shranjeno pot; `timed` = pot ima izbran čas (kartica pokaže tudi daljni odhod). */
export type SavedAttempt = {
  timeMode: TimeMode; time?: string; dayOffset?: number; mode?: SavedWhen['mode'];
  timed: boolean;
  /** Pri »vsak dan« iz zdaj: prvi avtobus mora odpeljati do te ure, sicer je današnje vožnje konec. */
  maxDepSec?: number;
};

/** Ali je »samo ta odhod« že mimo (ali ga sploh ni) — potem pot išče naslednji odhod. */
export function onceExpired(w: SavedWhen, today: number, nowSec: number): boolean {
  if (w.repeat !== 'once' || w.day == null) return false;
  const off = dayDiff(today, w.day);
  // Vožnja po polnoči (untilSec ≥ 24 h) velja še naslednji dan do svojega odhoda.
  if (off === -1 && w.untilSec != null && w.untilSec >= DAY) return nowSec + DAY > w.untilSec + ONCE_GRACE_SEC;
  if (off < 0) return true;
  if (off > 0) return false;
  if (w.untilSec != null) return nowSec > w.untilSec + ONCE_GRACE_SEC;
  return w.timeMode === 'arrive' && nowSec > hmSec(w.time);
}

/** Poskusi iskanja po vrsti, prvi z avtobusom velja. Brez časa: naslednji odhod zdaj. */
export function savedAttempts(w: SavedWhen | null | undefined, today: number, nowSec: number): SavedAttempt[] {
  const next: SavedAttempt[] = [{ timeMode: 'now', timed: false }];
  if (!w || onceExpired(w, today, nowSec)) return next;
  const t = hmSec(w.time);
  const at = (dayOffset: number): SavedAttempt => ({ timeMode: w.timeMode, time: w.time, dayOffset, mode: w.mode, timed: true });
  if (w.repeat === 'once') {
    const off = dayDiff(today, w.day!);
    // Dlje, kot seže načrtovalnik (danes + 6), še ni mogoče iskati: do takrat naslednji odhod.
    if (off > 6) return next;
    // Izbrana ura odhoda je danes že mimo, izbrani avtobus pa morda še ne: iskanje od zdaj,
    // samo današnje vožnje (medkrajevno »Zdaj« brez rezultata sicer da jutrišnje).
    if (off === 0 && w.timeMode === 'depart' && t < nowSec) return [{ timeMode: 'now', mode: w.mode, timed: true, maxDepSec: Math.max(DAY - 1, (w.untilSec ?? 0) + ONCE_GRACE_SEC) }];
    if (off === -1) return [{ timeMode: 'now', mode: w.mode, timed: true, maxDepSec: w.untilSec! - DAY + ONCE_GRACE_SEC }];
    return [at(off)];
  }
  if (w.timeMode === 'depart') {
    if (t >= nowSec) return [at(0), at(1)];
    if (nowSec > t + DAILY_LATE_SEC) return [at(1)];
    // Ura je mimo, vožnja okoli nje morda še ne (odhod ob 7:00, avtobus 7:20).
    return [{ timeMode: 'now', mode: w.mode, timed: true, maxDepSec: t + DAILY_LATE_SEC }, at(1)];
  }
  return t > nowSec ? [at(0), at(1)] : [at(1)];
}

/**
 * Shranjena pot z njenim časom, isto jedro kot načrtovalnik: kartica na Domu in odprtje
 * poti iz Priljubljenih tako pokažeta isti avtobus. null = ni povezave.
 */
export async function planSaved(gtfs: GTFS, from: Place, to: Place, when?: SavedWhen | null, signal?: AbortSignal):
  Promise<{ res: Extract<TripResult, { ok: true }>; timed: boolean } | null> {
  const { planTrip } = await import('./planTrip');
  for (const a of savedAttempts(when, dayNum(nowMb()), nowSecMb())) {
    const res = await planTrip({ gtfs, from, to, signal, timeMode: a.timeMode, timeStr: a.time, dayOffset: a.dayOffset, mode: a.mode });
    if (signal?.aborted) return null;
    if (!res.ok || res.plans.length === 0) continue;
    // S časom šteje samo pot z avtobusom (po zadnjem avtobusu da planAll pot peš: potem jutri).
    const busPlan = res.plans.find(p => p.legs.some(l => l.kind === 'bus'));
    if (a.timed && !busPlan) continue;
    if (a.maxDepSec != null) {
      const bus = busPlan?.legs.find(l => l.kind === 'bus') as BusLeg | undefined;
      if (!bus || bus.depSec > a.maxDepSec) continue;
    }
    return { res, timed: a.timed };
  }
  return null;
}

/** Kratek opis časa shranjene poti za seznam (»Vsak dan, odhod ob 7:30«); '' brez časa ali mimo. */
export function savedWhenLabel(w: SavedWhen | null | undefined, now: Date = nowMb()): string {
  if (!w) return '';
  const nowSec = now.getHours() * 3600 + now.getMinutes() * 60 + now.getSeconds();
  const today = dayNum(now);
  if (onceExpired(w, today, nowSec)) return '';
  const v = { time: w.time };
  if (w.repeat === 'daily') {
    return w.timeMode === 'depart' ? tr('Vsak dan, odhod ob {time}', v) : tr('Vsak dan, prihod do {time}', v);
  }
  const off = dayDiff(today, w.day!);
  const day = off === 0 ? tr('danes') : fmtDayOffset(off, (now.getDay() + off) % 7);
  const s = w.timeMode === 'depart' ? tr('{day}, odhod ob {time}', { ...v, day }) : tr('{day}, prihod do {time}', { ...v, day });
  return s.charAt(0).toUpperCase() + s.slice(1);
}

export type Commute = {
  /** Pot ima izbran čas: odhod je lahko daleč (jutri), kartica pokaže dan in uro. */
  timed: boolean;
  plan: Plan;
  bus: BusLeg;
  /** Hoja od izhodišča do postajališča prvega avtobusa. */
  walkSec: number;
  /** Naslednji dve vožnji iste linije in smeri s tega postajališča (vozni red). */
  next: number[];
};

/**
 * Pot z avtobusom od `from` do `to`: brez `when` zdaj, sicer ob shranjenem času (lahko jutri).
 * null, če je ni (samo hoja, ponoči, napaka).
 */
export async function planCommute(gtfs: GTFS, from: Place, to: Place, signal?: AbortSignal, when?: SavedWhen | null): Promise<Commute | null> {
  const found = await planSaved(gtfs, from, to, when, signal);
  if (!found) return null;
  const { res, timed } = found;
  // Prvi predlog, kot ga pokaže tudi karta; če je to pot peš, kartice ni (hoja je boljša).
  // Pot s shranjenim časom: prvi predlog z avtobusom — odhod si je potnik izbral sam
  // (jutri ob 7:30 je bila hoja prva, ker avtobus pelje šele ob 7:52).
  const hasBus = (p: Plan) => p.legs.some(l => l.kind === 'bus');
  const plan = timed ? res.plans.find(hasBus) : res.plans[0];
  if (!plan || !hasBus(plan)) return null;
  const i = plan.legs.findIndex(l => l.kind === 'bus');
  const bus = plan.legs[i] as BusLeg;
  const now = nowMb();
  const nowSec = now.getHours() * 3600 + now.getMinutes() * 60 + now.getSeconds();
  if (!timed && bus.depSec - nowSec > COMMUTE_MAX_AHEAD_SEC) return null;
  const walkSec = plan.legs.slice(0, i).reduce((a, l) => a + (l.kind === 'walk' ? l.sec : 0), 0);
  const next = bus.route.id >= EXT ? [] : upcomingDepartures(gtfs, bus.from.id, now, 400)
    .filter(d => d.route.id === bus.route.id && d.trip.headsign === bus.headsign && d.depSec > bus.depSec)
    .slice(0, 2)
    .map(d => d.depSec);
  return { timed, plan, bus, walkSec, next };
}

export type CommuteLive = {
  /** Vozilo je dodeljeno, čas prihaja iz živega vira. */
  live: boolean;
  delayMin: number | null;
  /** Pričakovani odhod kot trenutek (epoch ms). */
  expectedAt: number | null;
};

const hmMin = (hm: string): number | null => {
  const m = /^(\d{1,2}):(\d{2})/.exec(hm);
  return m ? +m[1] * 60 + +m[2] : null;
};

/** Živi podatek za avtobus poti. Medkrajevno ga ni (`live: false`); napaka omrežja vrže. */
export async function fetchCommuteLive(bus: BusLeg): Promise<CommuteLive> {
  const none: CommuteLive = { live: false, delayMin: null, expectedAt: null };
  if (bus.route.id >= EXT) return none;
  const arr = await fetchArrivalsForStopPoint(bus.from.id);
  const code = bus.route.short.toLowerCase();
  const sched = Math.floor(bus.depSec / 60) % 1440;
  // Ista linija, čas po voznem redu najbližje vožnji poti (do 2 min — OBA zaokroži na minuto).
  let best: (typeof arr)[number] | null = null;
  let bestD = 3;
  for (const a of arr) {
    if (a.lineCode.toLowerCase() !== code) continue;
    const m = hmMin(a.arrivalTime);
    if (m == null) continue;
    let d = Math.abs(m - sched);
    if (d > 720) d = 1440 - d;
    if (d < bestD) { bestD = d; best = a; }
  }
  // Zasilna kopija (Marprom ni odgovoril) ni »v živo«.
  if (!best || !best.predicted || best.stale) return none;
  return { live: true, delayMin: best.delayKnown ? best.delayMin : null, expectedAt: best.expectedAt ?? null };
}

export type CommuteView = {
  /** Odhod (sekunde od polnoči), z zamudo, če je znana. */
  depSec: number;
  /** Minut do odhoda (0 = odhaja). */
  minUntil: number;
  /** Minut do trenutka, ko je treba kreniti (≤ 0 = zdaj). */
  goMin: number;
  /** Kreniti bi bilo treba že več kot minuto nazaj — tega avtobusa ni več mogoče ujeti. */
  missed: boolean;
  live: boolean;
  /** Zamuda v minutah, samo če je znana in vsaj 1 min. */
  delayMin: number | null;
  /** Čas po voznem redu, ko se razlikuje od dejanskega (za prečrtan prikaz). */
  schedClock: string | null;
  clock: string;
  /** Odhod je dlje od COMMUTE_MAX_AHEAD_SEC: namesto odštevanja dan in ura (»Jutri ob 7:26«). */
  far: boolean;
  /** Dan odhoda od danes: 0 danes, 1 jutri … */
  dayAhead: number;
  /** Kdaj kreniti (ura), za daljni odhod. */
  goClock: string;
};

/**
 * `nowSec` mora biti v istem merilu kot časi poti: sekunde od polnoči dneva iskanja
 * (`plan.baseDay`), po polnoči torej + 24 h. `onTheWay`: potnik ni več na izhodišču
 * shranjene poti (hodi ali čaka na postajališču) — hoja od izhodišča takrat ne velja in
 * avtobus je zamujen šele, ko odpelje.
 */
export function commuteView(c: Commute, live: CommuteLive | null, nowSec: number, nowMs = Date.now(), onTheWay = false): CommuteView {
  const sched = c.bus.depSec;
  let dep = sched;
  const isLive = !!live?.live;
  if (isLive && live!.expectedAt != null) dep = Math.round(nowSec + (live!.expectedAt - nowMs) / 1000);
  else if (isLive && live!.delayMin != null) dep = sched + live!.delayMin * 60;
  const delay = isLive && live!.delayMin != null && live!.delayMin >= 1 ? live!.delayMin : null;
  const goSec = dep - c.walkSec - LEAVE_BUFFER_SEC - nowSec;
  const clock = fmtClock(dep);
  const schedClock = fmtClock(sched);
  return {
    depSec: dep,
    minUntil: Math.max(0, Math.round((dep - nowSec) / 60)),
    // Zaokroženo kot minUntil, da se na zaslonu sešteje (čez 21 min − 8 min hoje − 1 = 12).
    goMin: Math.max(0, Math.round(goSec / 60)),
    missed: onTheWay ? dep < nowSec - 30 : goSec < -60,
    live: isLive,
    delayMin: delay,
    schedClock: delay != null && schedClock !== clock ? schedClock : null,
    clock,
    far: dep - nowSec > COMMUTE_MAX_AHEAD_SEC,
    dayAhead: Math.max(0, Math.floor(dep / DAY) - Math.floor(nowSec / DAY)),
    goClock: fmtClock(dep - c.walkSec - LEAVE_BUFFER_SEC),
  };
}
