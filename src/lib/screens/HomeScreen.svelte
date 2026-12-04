<script lang="ts">
  import { onMount, onDestroy, type ComponentType } from 'svelte';
  import { MapPinned, CloudOff, ArrowDownToDot, ArrowUpFromDot } from 'lucide-svelte';
  import {
    nearestStops, upcomingDepartures, loadMeta, feedCoversDate,
    buildCenterIndex, stopServesCenter, matchesCenter, tripDestination,
    type GTFS, type Stop, type CenterDir, type CenterIndex,
  } from '../gtfs';
  import { online } from '../online';
  import { hasTwin } from '../simpleStops';
  import { boardDirection, liveDepSec, etaNowMin, fetchLiveForStops, hmToSec, LIVE_FRESH_MS } from '../departures';
  import { nowMb, nowSecMb } from '../clock';
  import type { Weather } from '../weather';
  import Screen from '../ui/Screen.svelte';
  import LiveDot from '../ui/LiveDot.svelte';
  import Skeleton from '../ui/Skeleton.svelte';
  import EmptyState from '../ui/EmptyState.svelte';
  import StopBoard, { type BoardRow } from '../ui/StopBoard.svelte';
  import { favStops } from '../favorites';
  import { homeShowNearby, homeShowFavs, nearbyRadiusM, seniorMode } from '../settings';
  import type { StopArrival } from '../realtime';
  import { fmtMonthYearGenitive } from '../time';
  import { track } from '../analytics';
  import { t, tr } from '../i18n';
  import Hint from '../ui/Hint.svelte';
  import ReadAloud from '../ui/ReadAloud.svelte';
  import { departuresSpeech, emptyStopSpeech } from '../readAloud';
  import { savedRoutes, type SavedPlace, type SavedWhen } from '../savedRoutes';
  import { pickByStart, loadCommuteCard } from '../commute';

  export let gtfs: GTFS | null;
  export let origin: { lat: number; lon: number };
  export let hasGeo: boolean;
  export let weather: Weather | null;
  export let onStopSelect: (s: Stop) => void;
  export let onOpenPlanner: () => void;
  export let onRequestLocation: () => Promise<void>;
  export let onOpenWeather: () => void = () => {};
  export let onOpenRoute: (from: SavedPlace, to: SavedPlace, when?: SavedWhen) => void = () => {};

  // Kartica »Odhod čez X min« za shranjeno pot, katere začetek je blizu.
  // Samo id (primitiv): lega se ob vklopljenem sledenju osveži vsakih nekaj sekund in
  // nov objekt bi sicer vsakič znova izrisal kartico in sprožil načrtovanje (pregled kode).
  $: commuteId = pickByStart($savedRoutes, origin, hasGeo)?.id ?? null;
  $: commuteRoute = commuteId ? $savedRoutes.find(r => r.id === commuteId) ?? null : null;
  let commuteStatus: 'loading' | 'ok' | 'none' = 'loading';
  $: showCommute = !!(gtfs && commuteRoute) && commuteStatus !== 'none';
  // Modul kartice se naloži enkrat, ko je pot prvič na voljo. Brez povezave se morda ne
  // naloži — takrat ostane »Kam greš?«.
  let cardPromise: Promise<any> | null = null;
  $: if (commuteId && !cardPromise) {
    cardPromise = loadCommuteCard().catch(() => { commuteStatus = 'none'; return null; });
  }

  let tick = 0;
  let timer: ReturnType<typeof setInterval> | null = null;
  let liveByStop: Record<number, StopArrival[]> = {};
  // Cas zadnjega uspesnega fetcha per postaja — stari zivi prihodi ob izpadu
  // OBA ne smejo vecno prekrivati svezih GTFS podatkov.
  let liveAt: Record<number, number> = {};
  let lastFetchedKey = '';
  // Zadnji krog poizvedb je v celoti padel (strežnik ali Marprom ne odgovarja).
  // Prej je to povedal le siv napis »Po voznem redu«, časi po voznem redu pa so
  // bili videti enako kot živi (evalvacija 04.10.2026, N3).
  let liveDown = false;

  // Datum veljavnosti voznih redov iz meta.json (prej hardkodiran string,
  // ki je ob vsaki osvezitvi GTFS zastarel).
  let feedLabel = '';
  // Preveri se vsak dan znova (dayKey): aplikacija, ki ostane odprta čez konec voznega
  // reda, je prej opozorilo izračunala le enkrat (pregled 12.10.2026).
  function expiredOn(g: GTFS | null, _dayKey: number): boolean {
    return g ? !feedCoversDate(g, nowMb()) : false;
  }
  $: feedExpired = expiredOn(gtfs, dayKey);

  onMount(async () => {
    timer = setInterval(() => { tick++; refreshLive(); }, 30_000);
    const m = await loadMeta();
    // Začetek obdobja voznega reda (feedStart), ne datum gradnje: ponovna gradnja istega
    // reda je sicer premaknila »velja od« (starejši meta.json ima samo `built`).
    const start = /^\d{8}$/.test(m?.feedStart ?? '')
      ? new Date(+m!.feedStart!.slice(0, 4), +m!.feedStart!.slice(4, 6) - 1, +m!.feedStart!.slice(6, 8), 12)
      : m?.built ? new Date(m.built) : null;
    // Rodilnik ("julija"), ne Intl imenovalnik ("julij") — glej lib/time.ts.
    if (start && !isNaN(start.getTime())) feedLabel = tr('Vozni red velja od {mesec}', { mesec: fmtMonthYearGenitive(start) });
  });
  onDestroy(() => { if (timer) clearInterval(timer); });

  // Filter smeri: 'to' = samo odhodi, ki še pridejo v center (Glavni trg ali
  // Avtobusna postaja kot ena od naslednjih postaj), 'from' = tisti, ki so center
  // že pustili za sabo. null = brez filtra.
  let centerFilter: CenterDir | null = null;

  // Indeks se zgradi enkrat na dan (vozni red se čez dan ne spreminja); dayKey
  // ga prek tick-a osveži čez polnoč.
  function dayKeyOf(_tick: number): number {
    const d = nowMb();
    return d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate();
  }
  function makeCenterIndex(g: GTFS | null, _dayKey: number): CenterIndex | null {
    return g ? buildCenterIndex(g, nowMb()) : null;
  }
  $: dayKey = dayKeyOf(tick);
  $: centerIndex = makeCenterIndex(gtfs, dayKey);

  // Kandidati so namenoma širši od prikazanih osmih: ko je filter vklopljen,
  // marsikatero najbližje postajališče odpade in seznam bi se brez rezerve
  // skrčil na dve kartici.
  $: nearCandidates = gtfs
    ? nearestStops(gtfs.stops, origin, 40).filter(s => s.d <= $nearbyRadiusM)
    : [];
  function pickStops<T extends Stop>(list: T[], idx: CenterIndex | null, dir: CenterDir | null, k: number): T[] {
    const ok = dir && idx ? list.filter(s => stopServesCenter(idx.get(s.id), dir)) : list;
    return ok.slice(0, k);
  }
  // V načinu za starejše je na zaslonu manj kartic in manj odhodov na kartico —
  // dolg seznam pri veliki pisavi zahteva le več drsenja, ne da bi kaj povedal.
  $: maxStops = $seniorMode ? 5 : 8;
  $: maxRows = $seniorMode ? 2 : 3;
  $: nearStops = pickStops(nearCandidates, centerIndex, centerFilter, maxStops);
  $: favStopList = pickStops(
    gtfs ? gtfs.stops.filter(s => $favStops.has(s.id)) : [],
    centerIndex, centerFilter, 50,
  );

  // Set stopId-jev, ki so trenutno na zaslonu. Ob spremembi (premik uporabnika, nova
  // priljubljena postaja) sproži svež fetch — poleg rednega 30 s poll-a.
  $: stopIdsKey = Array.from(new Set([...nearStops.map(s => s.id), ...favStopList.map(s => s.id)]))
    .sort((a, b) => a - b).join(',');
  $: if (gtfs && stopIdsKey && stopIdsKey !== lastFetchedKey) {
    lastFetchedKey = stopIdsKey;
    refreshLive();
  }

  // routeId lookup po route_short_name — za pravilno barvo LineBadge iz OBA LineCode.
  $: routeIdByShort = gtfs
    ? new Map(gtfs.routes.map(r => [r.short.toLowerCase(), r.id]))
    : new Map<string, number>();

  // Krog časovnika in krog ob spremembi postaj se lahko končata v drugem vrstnem redu;
  // o izpadu odloča samo zadnji začeti krog.
  let liveSeq = 0;
  async function refreshLive() {
    if (!gtfs) return;
    if (document.hidden) return; // app v ozadju — ne trosi proxy kvote
    const ids = Array.from(new Set([...nearStops.map(s => s.id), ...favStopList.map(s => s.id)]));
    if (ids.length === 0) { liveDown = false; return; }
    const seq = ++liveSeq;
    // Skupna pot s Priljubljenimi (departures.ts): brez voženj, ki se tu končajo
    // (prazen seznam → vozni red).
    const res = await fetchLiveForStops(gtfs, ids);
    const next: Record<number, StopArrival[]> = { ...liveByStop };
    for (const [id, arr] of res.got) { next[id] = arr; liveAt[id] = res.at; }
    liveByStop = next;
    if (seq === liveSeq) liveDown = res.allFailed;
  }

  // Ob izpadu ali brez povezave vrstice takoj preklopijo na vozni red — sicer bi do
  // dve minuti pisalo »prikazujemo vozni red«, vrstice pa bi kazale »v živo« (pregled 05.10.).
  $: liveOff = liveDown || !$online;
  // Ko se povezava vrne, ne čakaj na 30-sekundni krog.
  let wasOnline = true;
  $: if ($online !== wasOnline) {
    wasOnline = $online;
    if ($online) refreshLive();
  }

  // Imena postaj za "cilj" v načinu za starejše — zadnja postaja vožnje je
  // zanesljivejši cilj kot razrez opisa linije.
  $: stopNames = gtfs ? new Map(gtfs.stops.map(s => [s.id, s.name])) : new Map<number, string>();

  // Ob vklopljenem filtru se odhodi najprej presejejo in šele nato odreže prve
  // tri — sicer bi bila kartica prazna vedno, ko prvi trije odhodi peljejo v
  // napačno smer.
  function liveRows(stopId: number, arr: StopArrival[]): BoardRow[] {
    const e = centerIndex?.get(stopId);
    const out: BoardRow[] = [];
    const nowSec = nowSecMb();
    for (const a of arr) {
      // lineFallback: živ prihod nosi opis smeri iz OBA, ki se z opisom iz
      // voznega reda ne ujame vedno (glej matchesCenter).
      if (centerFilter && !matchesCenter(e, centerFilter, a.lineCode, a.headsign, { lineFallback: true })) continue;
      // Odštevanje od absolutnega pričakovanega časa (F7), ne od ETA ob prejemu.
      const eta = etaNowMin(a);
      out.push({
        routeId: routeIdByShort.get(a.lineCode.toLowerCase()) ?? a.lineId,
        routeShort: a.lineCode,
        headsign: a.headsign,
        minutesFromNow: eta,
        // Pričakovani čas (zdaj + ETA), ne čas po voznem redu — glej liveDepSec.
        depSec: liveDepSec(eta, nowSec),
        delayMin: a.delayMin,
        delayKnown: a.delayKnown,
        // »v živo« samo z dodeljenim vozilom; brez njega je tudi OBA le vozni red.
        live: a.predicted,
        schedSec: hmToSec(a.arrivalTime) ?? undefined,
      });
      if (out.length === maxRows) break;
    }
    return out;
  }

  function gtfsRows(stopId: number): BoardRow[] {
    if (!gtfs) return [];
    const e = centerIndex?.get(stopId);
    const out: BoardRow[] = [];
    for (const d of upcomingDepartures(gtfs, stopId, nowMb(), centerFilter ? 24 : maxRows)) {
      if (centerFilter && !matchesCenter(e, centerFilter, d.route.short, d.trip.headsign)) continue;
      out.push({
        routeId: d.route.id,
        routeShort: d.route.short,
        headsign: d.trip.headsign,
        minutesFromNow: d.minutesFromNow,
        depSec: d.depSec,
        destination: tripDestination(gtfs, d.trip, stopNames),
      });
      if (out.length === maxRows) break;
    }
    return out;
  }

  function rowsFor(stopId: number): BoardRow[] {
    const live = liveByStop[stopId];
    // Zivi podatki veljajo 2 min od zadnjega uspesnega fetcha; starejsi
    // padejo nazaj na GTFS (etaMin iz starega fetcha je ze zlagan).
    const fresh = Date.now() - (liveAt[stopId] ?? 0) < LIVE_FRESH_MS;
    if (!liveOff && live && live.length > 0 && fresh) {
      const rows = liveRows(stopId, live);
      // OBA vrne le bližnje prihode; če filter med njimi ne najde nič, ima vozni
      // red lahko primeren odhod malo kasneje.
      if (rows.length > 0 || !centerFilter) return rows;
    }
    return gtfsRows(stopId);
  }

  // Eksplicitni parametri namesto comma-operator trika — TS-cisto, odvisnosti jasne.
  function makeBoards<T extends Stop>(
    g: GTFS | null, list: T[], _live: typeof liveByStop, _tick: number,
    _idx: CenterIndex | null, filter: CenterDir | null, _senior: boolean, _off: boolean,
  ) {
    if (!g) return [];
    // Postajališči z istim imenom sta par čez cesto — brez namiga o smeri ju
    // uporabnik ne razlikuje (na Domu sta prej dvakrat pisala "UKC - Pobreška").
    // Dvojnik se išče v celem voznem redu: s filtrom »V center« ostane samo ena
    // stran, ki je potem kazala šifro (ponovna ocena 05.10.2026).
    return list.map(s => {
      const rows = rowsFor(s.id);
      return { stop: s as Stop, rows, directionHint: hasTwin(g, s) ? boardDirection(g, s.id, rows) : '' };
    // Ob vklopljenem filtru kartica brez odhodov ni odgovor na vprašanje
    // "kje ujamem avtobus v center" — raje je ni.
    }).filter(b => !filter || b.rows.length > 0);
  }
  // Glasno branje razdelka: postajališča in odhodi, kot jih kažejo kartice.
  function boardsSpeech(list: { stop: Stop; rows: BoardRow[] }[]): string {
    return departuresSpeech(list.map(b => ({
      name: b.stop.name, rows: b.rows,
      empty: gtfs && b.rows.length === 0 ? emptyStopSpeech(gtfs, b.stop.id) : undefined,
    })));
  }
  $: boards = makeBoards(gtfs, nearStops, liveByStop, tick, centerIndex, centerFilter, $seniorMode, liveOff);
  $: favBoards = makeBoards(gtfs, favStopList, liveByStop, tick, centerIndex, centerFilter, $seniorMode, liveOff);
  // »V živo« ob naslovu samo, če je vsaj ena prikazana vrstica res živa (dodeljeno
  // vozilo) — prej je zadoščal odgovor vira, vrstice pa so bile lahko vse »vozni red«.
  $: nearLive = boards.some(b => b.rows.some(r => r.live));
  $: favLive = favBoards.some(b => b.rows.some(r => r.live));

  $: CENTER_CHIPS = [
    { id: 'to', label: $t('V center'), icon: ArrowDownToDot },
    { id: 'from', label: $t('Iz centra'), icon: ArrowUpFromDot },
  ] as { id: CenterDir; label: string; icon: ComponentType }[];
  function toggleCenter(dir: CenterDir) {
    centerFilter = centerFilter === dir ? null : dir;
    track({ e: 'filter', d: [centerFilter === 'to' ? 'v-center' : centerFilter === 'from' ? 'iz-centra' : 'izklop'] });
  }
  $: centerSuffix = centerFilter === 'to' ? ' · ' + $t('v center') : centerFilter === 'from' ? ' · ' + $t('iz centra') : '';

  async function refresh() {
    await onRequestLocation();
    tick++;
    refreshLive();
  }
</script>

<Screen title={$t('Dom')} onRefresh={refresh}>
  <div class="px-4 pb-6 space-y-4 max-w-screen-sm mx-auto">
    <!-- Greeting / context strip -->
    <div class="flex items-start justify-between" class:mm-stack={$seniorMode}>
      <div class="min-w-0">
        <div class="t-subhead text-muted">
          {#if hasGeo}{$t('Blizu tebe')}{:else}{$t('Središče Maribora')}{/if}
        </div>
        {#if feedExpired}
          <div class="t-footnote mt-0.5" style="color: var(--status-delay)">{$t('Za danes ni voznega reda — vozni redi so zastareli')}</div>
        {:else if feedLabel}
          <div class="t-footnote text-muted mt-0.5">{feedLabel}</div>
        {/if}
      </div>
      {#if weather}
        <button class="pressable t-subhead flex items-center gap-1.5 rounded-full px-2.5 py-1 -mr-1 surface-2 border border-base shrink-0"
                on:click={onOpenWeather} aria-label={$t('Podrobno vreme')}>
          <span>{weather.emoji}</span>
          <span class="font-semibold">{weather.tempC}°</span>
          <span class="text-muted">{weather.label}</span>
        </button>
      {/if}
    </div>

    <!-- Odhod čez X min: shranjena pot z najbližjim začetkom (commute.ts). Rdeča kartica
         nadomesti »Kam greš?«, ta ostane kot vrstica pod njo. Brez poti (samo hoja,
         ponoči, napaka) je Dom tak kot prej. -->
    {#if gtfs && commuteRoute && cardPromise}
      {#key commuteRoute.id}
        {#await cardPromise then CommuteCard}
          {#if CommuteCard}
            <svelte:component this={CommuteCard} {gtfs} from={commuteRoute.from} to={commuteRoute.to} label={commuteRoute.label}
                         when={commuteRoute.when ?? null} bind:status={commuteStatus} {origin} {hasGeo}
                         onOpen={() => commuteRoute && onOpenRoute(commuteRoute.from, commuteRoute.to, commuteRoute.when)} />
          {/if}
        {/await}
      {/key}
    {/if}
    {#if showCommute}
      <button class="pressable w-full rounded-2xl px-4 py-3 text-left surface border border-base flex items-center gap-3"
              on:click={onOpenPlanner}>
        <MapPinned size={20} strokeWidth={2} color="var(--accent)" />
        <span class="t-body text-muted flex-1">{$t('Kam greš?')}</span>
      </button>
    {:else}
    <!-- Quick action: plan a route -->
    <button class="pressable w-full rounded-2xl p-4 text-left shadow-card flex items-center gap-3"
            style="background: linear-gradient(135deg, var(--hero-from), var(--hero-to)); color: white;"
            on:click={onOpenPlanner}>
      <div class="w-11 h-11 rounded-xl grid place-items-center" style="background: rgba(255,255,255,0.18)">
        <MapPinned size={22} strokeWidth={2} />
      </div>
      <div class="flex-1 min-w-0">
        <div class="t-headline">{$t('Kam greš?')}</div>
        <!-- Polno bel: s prosojnostjo 0,85 je imel na začetku preliva le 4,1 : 1. -->
        <div class="t-footnote">{$t('Načrtuj pot z avtobusom ali peš')}</div>
      </div>
    </button>
    {/if}

    <!-- Smer: pokaži samo postajališča, s katerih se pelje v center (Glavni trg
         ali Avtobusna postaja kot ena od naslednjih postaj) oziroma iz njega. -->
    <div class="flex gap-2" role="group" aria-label={$t('Smer vožnje')}>
      {#each CENTER_CHIPS as c (c.id)}
        {@const on = centerFilter === c.id}
        <button type="button"
                class="pressable flex-1 rounded-full border flex items-center justify-center gap-2 t-subhead font-semibold"
                style="touch-action: manipulation; min-height: {$seniorMode ? '56px' : '44px'};
                       background: {on ? 'var(--accent)' : 'var(--surface-2)'};
                       color: {on ? '#ffffff' : 'var(--text)'};
                       border-color: {on ? 'var(--accent)' : 'var(--border)'};"
                aria-pressed={on}
                on:click={() => toggleCenter(c.id)}>
          <svelte:component this={c.icon} size={$seniorMode ? 22 : 17} strokeWidth={2}
                            color={on ? '#ffffff' : 'var(--text-muted)'} />
          {c.label}
        </button>
      {/each}
    </div>

    <!-- Izpad živih podatkov: povej naravnost, da so časi po voznem redu in zamud ne
         poznamo — siv napis »Po voznem redu« ob naslovu je bil premalo. -->
    {#if gtfs && liveOff}
      <div class="surface-2 border border-base rounded-2xl px-4 py-3 flex items-start gap-3" role="status">
        <span class="shrink-0 mt-0.5"><CloudOff size={20} color="var(--status-delay)" /></span>
        <div class="t-subhead">
          {!$online
            ? $t('Brez povezave. Prikazujemo vozni red, zamud ne poznamo.')
            : $t('Podatki v živo trenutno niso na voljo. Prikazujemo vozni red, zamud ne poznamo.')}
        </div>
      </div>
    {/if}

    <!-- Nearby boards (toggable v nastavitvah) -->
    {#if $homeShowNearby}
    {#if !gtfs}
      {#each Array(3) as _}
        <div class="surface rounded-2xl border border-base p-4 space-y-3">
          <Skeleton height="20px" width="60%" />
          <Skeleton height="40px" />
          <Skeleton height="40px" />
        </div>
      {/each}
    {:else if !hasGeo}
      <EmptyState icon={MapPinned} title={$t('Dovoli lokacijo')} body={$t('Omogoči dostop do lokacije, da vidiš odhode iz najbližjih postajališč.')}>
        <button class="pressable h-11 px-5 rounded-xl t-subhead font-semibold"
                style="background: var(--accent); color: #ffffff;"
                on:click={refresh}>{$t('Omogoči lokacijo')}</button>
      </EmptyState>
    {:else if boards.length === 0 && centerFilter}
      <EmptyState icon={CloudOff}
                  title={centerFilter === 'to' ? $t('V bližini ni odhodov v center') : $t('V bližini ni odhodov iz centra')}
                  body={$t('Ta smer se s postajališč v tvoji bližini zdaj ne pelje. Poglej vse odhode ali poskusi čez nekaj minut.')}>
        <button class="pressable h-11 px-5 rounded-xl t-subhead font-semibold"
                style="background: var(--accent); color: #ffffff;"
                on:click={() => centerFilter = null}>{$t('Pokaži vse odhode')}</button>
      </EmptyState>
    {:else if boards.length === 0}
      <EmptyState icon={CloudOff} title={$t('Ni postajališč v bližini')} body={$t('Premakni se bližje središču mesta.')} />
    {:else}
      <div class="flex items-center justify-between pt-1" class:mm-stack={$seniorMode}>
        <h2 class="t-footnote text-muted uppercase tracking-wide">{$t('Najbližja postajališča')}{centerSuffix}</h2>
        <div class="flex items-center gap-2">
          <LiveDot live={nearLive} label={nearLive ? $t('V živo') : $t('Po voznem redu')} />
          <ReadAloud label={$t('Najbližja postajališča')} text={() => boardsSpeech(boards)} />
        </div>
      </div>
      <Hint id="home.stop" text={$t('Tapni ime postajališča za vse odhode in lego na karti.')} />

      {#each boards as b (b.stop.id)}
        <StopBoard {gtfs} stop={b.stop} rows={b.rows} directionHint={b.directionHint}
                   distanceM={(b.stop as any).d} onSelect={onStopSelect} />
      {/each}
    {/if}
    {/if}

    {#if $homeShowFavs && favBoards.length > 0}
      <div class="flex items-center justify-between pt-2" class:mm-stack={$seniorMode}>
        <h2 class="t-footnote text-muted uppercase tracking-wide">{$t('Priljubljena postajališča')}{centerSuffix}</h2>
        <div class="flex items-center gap-2">
          <LiveDot live={favLive} label={favLive ? $t('V živo') : $t('Po voznem redu')} />
          <ReadAloud label={$t('Priljubljena postajališča')} text={() => boardsSpeech(favBoards)} />
        </div>
      </div>
      {#each favBoards as b (b.stop.id)}
        <StopBoard {gtfs} stop={b.stop} rows={b.rows} directionHint={b.directionHint}
                   starred onSelect={onStopSelect} />
      {/each}
    {/if}
  </div>
</Screen>

<style>
  /* Pri +50 % besedila se vrstica "naslov levo, oznaka desno" razbije v dva
     ozka stolpca, ki oba lomita besede. V načinu za starejše gre v dve vrstici. */
  .mm-stack {
    flex-direction: column;
    align-items: flex-start;
    gap: 0.5rem;
  }
</style>
