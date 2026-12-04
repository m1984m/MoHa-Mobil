import { tr, plural, locale } from './i18n';
import { nowMb } from './clock';
import { rowTarget, departsFromStop, nextServiceDeparture, type GTFS } from './gtfs';
import { fmtClock, fmtDayOffset } from './time';
import type { DepartureRow } from './departures';
import type { PlanLeg, Plan } from './planner';
import type { DayWeather } from './weather';
import { ijppRouteInfo } from './ijppInfo';

// Besedila za glasno branje (gumb ui/ReadAloud.svelte, glas speech.ts).
//
// Pravila: celi stavki s piko (glas med njimi naredi premor, speech.ts po njih
// deli dolga besedila); števila z besedo v pravem sklonu (1 minuta, 2 minuti,
// 3 minute, 5 minut); ure kot 14:35. Imena postaj in smeri so v imenovalniku
// ("smer Kamnica"), ker jih ne znamo zanesljivo sklanjati.

// Pozdrav po uri na telefonu, samo v Petrini predstavitvi (kartica "Spoznaj Petro").
// Branje odhodov se začne takoj z vsebino (Matej: pozdrav je podaljšal odziv).
// 4–10 h jutro, 10–18 h dan, sicer večer — "lahko noč" je slovo, ne pozdrav.
export function greeting(d = nowMb()): string {
  const h = d.getHours();
  if (h >= 4 && h < 10) return tr('Dobro jutro');
  if (h >= 10 && h < 18) return tr('Dober dan');
  return tr('Dober večer');
}

// Koliko prihodov na postajališče se prebere (Matej: prve tri). Zaslon pokaže več;
// branje je krajše, ker poslušalec zapomni prve odhode, in porabi manj kvote glasu.
export const MAX_READ = 3;

function word(n: number, sl: [string, string, string, string], en: [string, string]): string {
  return `${n} ${plural(n, sl, en)}`;
}
const MIN_SL: [string, string, string, string] = ['minuto', 'minuti', 'minute', 'minut'];
const MIN_EN: [string, string] = ['minute', 'minutes'];

function minuteWord(n: number): string {
  return plural(n, MIN_SL, MIN_EN);
}

// Trajanje v tožilniku ("pojdi peš 1 minuto", "počakaj 1 uro in 10 minut") ali v
// imenovalniku ("Predlog 2: 1 ura in 10 minut").
function duration(min: number, sklon: 'tož' | 'im' = 'tož'): string {
  const m = Math.max(1, Math.round(min));
  const mins: [string, string, string, string] = sklon === 'tož' ? MIN_SL : ['minuta', 'minuti', 'minute', 'minut'];
  if (m < 60) return word(m, mins, MIN_EN);
  const h = Math.floor(m / 60), r = m % 60;
  const ure = word(h, sklon === 'tož' ? ['uro', 'uri', 'ure', 'ur'] : ['ura', 'uri', 'ure', 'ur'], ['hour', 'hours']);
  return r ? tr('{h} in {m}', { h: ure, m: word(r, mins, MIN_EN) }) : ure;
}

// Isti cilj kot na zaslonu (rowTarget): zadnji del opisa, krožna linija »Krožna prek …«.
function dest(line: string, headsign: string, destination?: string): string {
  return rowTarget(null, line, headsign, destination).dest;
}

// ── Odhodi s postajališča ───────────────────────────────────────────────────

// "Linija G6, smer Kamnica, čez 4 minute. V živo. Zamuja 2 minuti."
// Vir (v živo / po voznem redu) se pove pri vsaki vrstici, razen kadar je za vse
// vrstice postajališča enak: takrat ga departuresSpeech pove enkrat (F12).
const sourceSentence = (r: DepartureRow) => r.live ? tr('V živo.') : tr('Po voznem redu.');
function rowSentence(r: DepartureRow, withSource = true): string {
  const d0 = dest(r.routeShort, r.headsign, r.destination);
  let s: string;
  if (r.minutesFromNow <= 0) s = tr('Linija {line}, smer {dest}, prihaja zdaj.', { line: r.routeShort, dest: d0 });
  else if (r.minutesFromNow < 60) s = tr('Linija {line}, smer {dest}, čez {n} {enota}.', { line: r.routeShort, dest: d0, n: r.minutesFromNow, enota: minuteWord(r.minutesFromNow) });
  else s = tr('Linija {line}, smer {dest}, ob {time}.', { line: r.routeShort, dest: d0, time: fmtClock(r.depSec) });
  const d = r.delayMin ?? 0;
  if (r.delayKnown && d >= 1) s += ' ' + tr('Zamuja {n} {enota}.', { n: d, enota: minuteWord(d) });
  else if (r.delayKnown && d <= -1) s += ' ' + tr('Vozi {n} {enota} pred voznim redom.', { n: -d, enota: minuteWord(-d) });
  if (withSource) s += ' ' + sourceSentence(r);
  return s;
}

type NextDay = { dayOffset: number; weekday: number; depSec: number; route: { short: string } } | null;

// Prazno postajališče: končna postaja, s katere nič ne odpelje, ali »danes ni več odhodov«.
export function emptyStopSpeech(g: GTFS, stopId: number): string {
  return departsFromStop(g, stopId) ? noMoreToday(nextServiceDeparture(g, stopId)) : tr('Končno postajališče: od tu avtobusi ne odpeljejo.');
}

// Ko danes ni več odhodov: kdaj je prvi naslednji.
export function noMoreToday(next: NextDay = null): string {
  if (!next) return tr('Danes ni več odhodov') + '.';
  return tr('Danes ni več odhodov. Prvi {day} ob {time}, linija {line}.', {
    day: fmtDayOffset(next.dayOffset, next.weekday), time: fmtClock(next.depSec), line: next.route.short,
  });
}

export type StopSpeech = { name: string; rows: DepartureRow[]; empty?: string };

export function departuresSpeech(stops: StopSpeech[]): string {
  return stops.map(st => {
    const rows = st.rows.slice(0, MAX_READ);
    const same = rows.length > 0 && rows.every(r => !!r.live === !!rows[0].live);
    const body = rows.length
      ? (same ? sourceSentence(rows[0]) + ' ' : '') + rows.map(r => rowSentence(r, !same)).join(' ')
      : (st.empty ?? noMoreToday());
    return tr('Postajališče {stop}.', { stop: st.name }) + ' ' + body;
  }).join(' ');
}

// Odhod iz voznega reda (gtfs.upcomingDepartures) v obliki vrstice za branje.
export function gtfsRow(d: { route: { id: number; short: string }; trip: { headsign: string }; minutesFromNow: number; depSec: number }): DepartureRow {
  return { routeId: d.route.id, routeShort: d.route.short, headsign: d.trip.headsign, minutesFromNow: d.minutesFromNow, depSec: d.depSec };
}

// ── Avtobus ─────────────────────────────────────────────────────────────────

export function vehicleSpeech(v: {
  line: string; headsign: string;
  nextStop?: string | null; etaMin?: number | null; delayMin?: number | null;
  stops: { name: string; sec: number }[];
}): string {
  let s = tr('Avtobus linije {line}, smer {dest}.', { line: v.line, dest: dest(v.line, v.headsign) });
  if (v.nextStop) {
    const eta = v.etaMin;
    if (eta == null) s += ' ' + tr('Naslednje postajališče {stop}.', { stop: v.nextStop });
    else if (eta <= 0) s += ' ' + tr('Naslednje postajališče {stop}, prihaja zdaj.', { stop: v.nextStop });
    else s += ' ' + tr('Naslednje postajališče {stop}, čez {n} {enota}.', { stop: v.nextStop, n: eta, enota: minuteWord(eta) });
  }
  const d = v.delayMin ?? 0;
  if (d >= 1) s += ' ' + tr('Zamuja {n} {enota}.', { n: d, enota: minuteWord(d) });
  else if (d <= -1) s += ' ' + tr('Vozi {n} {enota} pred voznim redom.', { n: -d, enota: minuteWord(-d) });
  const rest = v.stops.filter(x => x.name !== v.nextStop).slice(0, 4);
  if (rest.length) {
    s += ' ' + tr('Naslednja postajališča: {list}.', {
      list: rest.map(x => tr('{stop} ob {time}', { stop: x.name, time: fmtClock(x.sec) })).join(', '),
    });
  }
  return s;
}

// ── Pot ─────────────────────────────────────────────────────────────────────

// Koliko dni je minilo od dneva iskanja poti (Plan.baseDay, YYYYMMDD): 0 = isti dan.
export function daysSincePlanDay(day: number | null | undefined, now: Date = nowMb()): number {
  if (day == null) return 0;
  const a = Date.UTC(Math.floor(day / 10000), Math.floor(day / 100) % 100 - 1, day % 100);
  const b = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  return Math.max(0, Math.round((b - a) / 86_400_000));
}
// Ali je čas poti (sekunde od polnoči dneva iskanja) na naslednji dan glede na danes.
export function isTomorrow(sec: number, baseDay?: number | null, now: Date = nowMb()): boolean {
  return planDayOffset(sec, baseDay, now) >= 1;
}
// Za koliko dni od danes je čas poti: 0 = danes, 1 = jutri, 2+ = izbrani dan (npr. nedelja).
export function planDayOffset(sec: number, baseDay?: number | null, now: Date = nowMb()): number {
  return Math.max(0, Math.floor((sec - daysSincePlanDay(baseDay, now) * 86_400) / 86_400));
}
// Oznaka dneva za čas poti: '' danes, sicer »jutri« ali »v nedeljo«.
export function planDayWord(sec: number, baseDay?: number | null, now: Date = nowMb()): string {
  const k = planDayOffset(sec, baseDay, now);
  if (k === 0) return '';
  return fmtDayOffset(k, (now.getDay() + k) % 7);
}

const isRail = (routeId: number) => ijppRouteInfo(routeId)?.rail === true;

export function planSpeech(legs: PlanLeg[], cilj: string, baseDay?: number | null): string {
  const walkSec = (from: number, to: number) =>
    legs.slice(from, to).reduce((a, l) => a + (l.kind === 'walk' ? l.sec : 0), 0);
  // Naslov iz iskalnika pride s številko spredaj (»87, Ulica Veljka Vlahovića«): beremo ga kot naslov,
  // ulica in nato številka (Matej 18.11.2026 po posluhu izbral »Pot do naslova …«).
  const naslov = /^(\d+\s?[a-zA-Z]?),\s*(.+)$/.exec((cilj ?? '').trim());
  const out: string[] = [
    naslov ? tr('Pot do naslova {cilj}.', { cilj: `${naslov[2]} ${naslov[1]}` })
      : cilj ? tr('Pot do cilja {cilj}.', { cilj }) : tr('Pot do cilja.'),
  ];

  const first = legs.findIndex(l => l.kind === 'bus');
  if (first < 0) {
    // »Pojdi peš eno minuto.« je zvenelo okorno (Matej 18.11.2026).
    out.push(tr('Avtobusa ne potrebuješ, do cilja je {trajanje} hoje.', { trajanje: duration(walkSec(0, legs.length) / 60, 'im') }));
    return out.join(' ');
  }
  let last = first;
  legs.forEach((l, i) => { if (l.kind === 'bus') last = i; });
  const leave = (legs[first] as Extract<PlanLeg, { kind: 'bus' }>).depSec - walkSec(0, first);
  const arrive = (legs[last] as Extract<PlanLeg, { kind: 'bus' }>).arrSec + walkSec(last + 1, legs.length);
  // Kot PlanSteps: več kot 90 s po času odhoda je odhod mimo (pot na karti je lahko stara).
  const now = nowMb();
  const days = daysSincePlanDay(baseDay, now);
  const nowSec = now.getHours() * 3600 + now.getMinutes() * 60 + now.getSeconds() + days * 86_400;
  if (leave < nowSec - 90) out.push(tr('Ta odhod je mimo.') + ' ' + tr('Poišči novega.'));
  else {
    const leaveD = planDayWord(leave, baseDay, now), arrD = planDayWord(arrive, baseDay, now);
    const time = fmtClock(leave) + (leaveD ? ' ' + leaveD : '');
    const arr = fmtClock(arrive) + (arrD && arrD !== leaveD ? ' ' + arrD : '');
    out.push(tr('Kreni ob {time}, na cilju boš ob {arr}.', { time, arr }));
  }
  // Načrtovalnik računa po voznem redu, brez živih zamud (F12).
  out.push(tr('Po voznem redu, zamude niso upoštevane.'));

  // Ura, ob kateri se konča prejšnji korak — iz nje se vidi čakanje pred busom.
  let clock = leave;
  for (const l of legs) {
    if (l.kind === 'walk') {
      clock += l.sec;
      // Hoja pod 30 m ni korak: potnik je že na postaji (kot v PlanSteps).
      if (l.meters < 30) continue;
      const tj = duration(l.sec / 60);
      if (l.toStop && l.fromStop) out.push(tr('Pojdi peš {trajanje} od postajališča {od} do postajališča {do}.', { trajanje: tj, od: l.fromStop.name, do: l.toStop.name }));
      else if (l.toStop) out.push(tr('Pojdi peš {trajanje} do postajališča {stop}.', { trajanje: tj, stop: l.toStop.name }));
      else out.push(tr('Pojdi peš {trajanje} do cilja.', { trajanje: tj }));
    } else {
      const wait = l.depSec - clock;
      if (wait >= 60) out.push(tr('Počakaj {trajanje}.', { trajanje: duration(wait / 60) }));
      // Vlak ni avtobus (F17); nadomestni avtobus SŽ je avtobus.
      const board = { time: fmtClock(l.depSec), stop: l.from.name, line: l.route.short, dest: dest(l.route.short, l.headsign) };
      out.push(isRail(l.route.id)
        ? tr('Ob {time} na postaji {stop} vstopi na vlak {line}, smer {dest}.', board)
        : tr('Ob {time} na postajališču {stop} vstopi na avtobus linije {line}, smer {dest}.', board));
      out.push(tr('Izstopi na postajališču {stop} ob {time}, po {n} {enota}.', {
        stop: l.to.name, time: fmtClock(l.arrSec), n: l.stopCount,
        enota: plural(l.stopCount, ['postajališču', 'postajališčih', 'postajališčih', 'postajališčih'], ['stop', 'stops']),
      }));
      clock = l.arrSec;
    }
  }
  return out.join(' ');
}

// Kartica »Odhod čez X min« (commute.ts): naslednji avtobus poti in kdaj kreniti.
export function commuteSpeech(o: {
  title?: string; line: string; routeId: number; stop: string; clock: string;
  minUntil: number; delayMin: number | null; live: boolean;
  /** null: potnik je že na poti, »Pojdi čez« se ne bere. */
  goMin: number | null; missedClock?: string | null;
  /** Daljni odhod shranjene poti (»Jutri ob 7:26«): namesto odštevanja dan, ura in kdaj kreniti. */
  far?: { when: string; goClock: string } | null;
}): string {
  const out: string[] = [];
  if (o.title) out.push(o.title + '.');
  if (o.missedClock) out.push(tr('Avtobusa ob {time} ne ujameš več.', { time: o.missedClock }));
  if (o.far) {
    const v = { line: o.line, stop: o.stop, when: o.far.when };
    out.push(isRail(o.routeId) ? tr('Vlak {line} s postaje {stop}: {when}.', v)
      : tr('Avtobus linije {line} s postajališča {stop}: {when}.', v));
    out.push(tr('Čas je po voznem redu.'));
    if (o.goMin != null) out.push(tr('Pojdi ob {time}.', { time: o.far.goClock }));
    return out.join(' ');
  }
  const v = { line: o.line, stop: o.stop, time: o.clock, trajanje: duration(o.minUntil) };
  const rail = isRail(o.routeId);
  if (o.minUntil <= 0) {
    out.push(rail ? tr('Vlak {line} s postaje {stop} odhaja zdaj.', v)
      : tr('Avtobus linije {line} s postajališča {stop} odhaja zdaj.', v));
  } else {
    out.push(rail ? tr('Vlak {line} s postaje {stop} odpelje ob {time}, čez {trajanje}.', v)
      : tr('Avtobus linije {line} s postajališča {stop} odpelje ob {time}, čez {trajanje}.', v));
  }
  if (!o.live) out.push(tr('Čas je po voznem redu.'));
  else if (o.delayMin) out.push(tr('Zamuja {trajanje}.', { trajanje: duration(o.delayMin) }));
  if (o.goMin != null) out.push(o.goMin <= 0 ? tr('Pojdi zdaj.') : tr('Pojdi čez {trajanje}.', { trajanje: duration(o.goMin) }));
  return out.join(' ');
}

// Predlogi poti v načrtovalniku.
export function candidatesSpeech(plans: Plan[]): string {
  return plans.map((p, i) => {
    const buses = p.legs.filter(l => l.kind === 'bus') as Extract<PlanLeg, { kind: 'bus' }>[];
    const how = buses.length === 0 ? tr('peš')
      : p.transfers === 0 ? tr('brez prestopanja')
      : word(p.transfers, ['prestop', 'prestopa', 'prestopi', 'prestopov'], ['change', 'changes']);
    let s = tr('Predlog {i}: {trajanje}, prihod ob {time}, {kako}.', {
      i: i + 1, trajanje: duration((p.arrSec - p.depSec) / 60, 'im'), time: fmtClock(p.arrSec), kako: how,
    });
    if (buses.length) s += ' ' + tr('Linije: {list}.', { list: buses.map(b => b.route.short).join(', ') });
    if (i === 0) s += ' ' + tr('Ta predlog je priporočen.');
    return s;
  }).join(' ');
}

// ── Vozni redi ──────────────────────────────────────────────────────────────

type Dep = { route: { short: string }; trip: { headsign: string }; depSec: number };

// `nowSec` je sekunda dneva, kadar je izbran današnji dan — takrat se berejo
// naslednji odhodi; za drug dan prvi in zadnji odhod po linijah.
export function stopTimetableSpeech(stop: string, day: string, deps: Dep[], nowSec: number | null): string {
  const s = tr('Vozni red postajališča {stop}, {dan}.', { stop, dan: day.toLowerCase() });
  if (deps.length === 0) return s + ' ' + tr('Ni odhodov za izbrani dan.');
  const sorted = [...deps].sort((a, b) => a.depSec - b.depSec);
  if (nowSec != null) {
    const next = sorted.filter(d => d.depSec >= nowSec).slice(0, MAX_READ);
    if (next.length) {
      return s + ' ' + tr('Naslednji odhodi: {list}.', {
        list: next.map(d => tr('linija {line} ob {time}', { line: d.route.short, time: fmtClock(d.depSec) })).join(', '),
      });
    }
  }
  const byLine = new Map<string, { first: number; last: number }>();
  for (const d of sorted) {
    const x = byLine.get(d.route.short);
    if (!x) byLine.set(d.route.short, { first: d.depSec, last: d.depSec });
    else x.last = d.depSec;
  }
  const lines = [...byLine].slice(0, 10).map(([line, x]) =>
    tr('Linija {line}: prvi odhod ob {first}, zadnji ob {last}.', { line, first: fmtClock(x.first), last: fmtClock(x.last) }));
  return [s, nowSec != null ? noMoreToday() : '', ...lines].filter(Boolean).join(' ');
}

export function lineTimetableSpeech(o: {
  line: string; dir: string; day: string; stop: string | null; times: number[]; nowSec: number | null;
}): string {
  const parts = [tr('Linija {line}, smer {dir}, {dan}.', { line: o.line, dir: dest(o.line, o.dir), dan: o.day.toLowerCase() })];
  if (o.stop) parts.push(tr('Postajališče {stop}.', { stop: o.stop }));
  const times = [...o.times].sort((a, b) => a - b);
  if (times.length === 0) { parts.push(tr('Ni voženj za izbrani dan.')); return parts.join(' '); }
  if (o.nowSec != null) {
    const next = times.filter(x => x >= o.nowSec!).slice(0, MAX_READ);
    if (next.length) parts.push(tr('Naslednji odhodi ob {list}.', { list: next.map(fmtClock).join(', ') }));
    else parts.push(tr('Danes ni več odhodov') + '.');
  }
  parts.push(tr('Prvi odhod ob {first}, zadnji ob {last}, skupaj {n}.', {
    first: fmtClock(times[0]), last: fmtClock(times[times.length - 1]),
    n: word(times.length, ['odhod', 'odhoda', 'odhodi', 'odhodov'], ['departure', 'departures']),
  }));
  return parts.join(' ');
}

// ── Vreme in cene ───────────────────────────────────────────────────────────

function degrees(n: number): string {
  return `${n} ${plural(Math.abs(n), ['stopinja', 'stopinji', 'stopinje', 'stopinj'], ['degree', 'degrees'])}`;
}

export function weatherSpeech(d: DayWeather): string {
  const out = [
    tr('Vreme danes: {temp}, {opis}.', { temp: degrees(d.tempC), opis: d.label.toLowerCase() }),
    tr('Najvišja temperatura {max}, najnižja {min}.', { max: degrees(d.tempMax), min: degrees(d.tempMin) }),
  ];
  const mm = Math.round(d.precipSumMm * 10) / 10;
  if (mm > 0) {
    const unit = Number.isInteger(mm)
      ? plural(mm, ['milimeter', 'milimetra', 'milimetri', 'milimetrov'], ['millimetre', 'millimetres'])
      : plural(2, ['milimeter', 'milimetra', 'milimetri', 'milimetrov'], ['millimetre', 'millimetres']);
    out.push(tr('Padavine: {mm} {enota}.', { mm: mm.toLocaleString(locale()), enota: unit }));
  } else {
    out.push(tr('Brez padavin.'));
  }
  // "do" zahteva rodilnik: do 1 kilometra, do 3 kilometrov.
  out.push(tr('Veter do {n} na uro.', { n: word(Math.round(d.windMaxKmh), ['kilometra', 'kilometrov', 'kilometrov', 'kilometrov'], ['kilometre', 'kilometres']) }));
  out.push(tr('Sončni vzhod ob {a}, zahod ob {b}.', { a: d.sunrise, b: d.sunset }));
  return out.join(' ');
}

// Cenik: uvod, skupine vozovnic ("Dnevne vozovnice: Dnevna, 6,00 €; …") in še
// odstavki, ki jih okno kaže pod tabelami.
export function faresSpeech(
  intro: string,
  groups: { title: string; rows: { label: string; note?: string; price: string }[] }[],
  more: string[] = [],
): string {
  const g = groups.map(x => `${x.title}: ` + x.rows.map(r => `${r.label}${r.note ? ` (${r.note})` : ''}, ${r.price}`).join('; ') + '.');
  return [intro, ...g, ...more].join(' ');
}
