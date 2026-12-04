<script lang="ts">
  import { backdrop, sheet } from '../motion';
  import { onDestroy, onMount, tick } from 'svelte';
  import { Navigation, X, Star, Clock, Footprints, Bus, Flame, Leaf, Share2, CalendarClock, ArrowLeft, MapPin, Check, Search, MoonStar, TriangleAlert, Bike, Plus, Minus, ChevronDown, AlarmClockPlus } from 'lucide-svelte';
  import StopTimetableModal from './StopTimetableModal.svelte';
  import LineTimetableModal from './LineTimetableModal.svelte';
  import MapView from '../MapView.svelte';
  import BottomSheet from '../BottomSheet.svelte';
  import LineBadge from '../ui/LineBadge.svelte';
  import PlanSteps from '../ui/PlanSteps.svelte';
  import LiveDot from '../ui/LiveDot.svelte';
  import ReadAloud from '../ui/ReadAloud.svelte';
  import IjppDepartures from '../ui/IjppDepartures.svelte';
  import { departuresSpeech, noMoreToday, emptyStopSpeech, gtfsRow, vehicleSpeech, planSpeech, planDayWord } from '../readAloud';
  import { liveDepartureRows, routeIdIndex, liveDepartures, liveDepSec, etaNowMin, hmToSec as schedOf, LIVE_FRESH_MS } from '../departures';
  import { upcomingDepartures, nextServiceDeparture, nearestStops, loadShapes, shapesForStop, stopsOnSameRoutes, routeColor, rowTarget, departsFromStop, todayServiceIds, type GTFS, type Shape, type Stop, type Trip } from '../gtfs';
  import { nowMb, nowSecMb } from '../clock';
  import DepartureStatus from '../ui/DepartureStatus.svelte';
  import { online } from '../online';
  import { searchStops, twinStopHint } from '../simpleStops';
  import { activeVehicles, findTripForLiveBus, nearestTripStopIdx, precomputeVehiclesIndexes, type Vehicle } from '../vehicles';
  import type { Plan } from '../planner';
  import { favStops } from '../favorites';
  import { liveVehicles, smoothedVehicles, liveStaleSec, startPolling, stopPolling, fetchArrivalsForStopPoint, type LiveVehicle, type StopArrival } from '../realtime';
  import { mapStyleKind, departureDisplay, compactLists, getWalkMps, showBikes } from '../settings';
  import { bikeStations, bikesError, startBikes, nearestBikeStation, type BikeStation } from '../bikes';
  import { pushBack, type BackRelease } from '../backstack';
  import DepartureTime from '../ui/DepartureTime.svelte';
  import { savedRoutes, type SavedWhen } from '../savedRoutes';
  import { dayNum, savedWhenLabel } from '../commute';
  import { focusTrap } from '../focusTrap';
  import { toast } from '../toast';
  import { walkRoutingDegraded } from '../routing';
  import { fmtClock, fmtDuration, fmtWaitSentence, fmtDayOffset, LEAVE_HINT_MAX_MIN } from '../time';
  import { t, tr, plural, locale } from '../i18n';
  import Hint from '../ui/Hint.svelte';
  import { hintVisible } from '../onboarding';

  export let gtfs: GTFS | null;
  export let origin: { lat: number; lon: number };
  export let hasGeo: boolean;
  export let selectedStop: Stop | null = null;
  export let activePlan: { plan: Plan; geoms: { kind: 'walk' | 'bus'; coords: [number, number][]; color: string }[]; from: { lat: number; lon: number; name: string }; to: { lat: number; lon: number; name: string } } | null = null;
  export let onStopChange: (s: Stop | null) => void;
  export let onClearPlan: () => void;
  export let onOpenPlanner: () => void;
  export let onLongPressDest: (lat: number, lon: number) => void;
  export let onPlanToStop: (s: Stop) => void;
  // Zvonec pri odhodu: čarovnik za opomnik s tem postajališčem, avtobusom in uro (N8).
  export let onRemind: (p: import('../alarms').RemindPrefill) => void = () => {};
  export let hasAlternatives: boolean = false;
  // Preprost pogled: brez iskanja, MBajk, bucike in gumba Načrtuj; namesto njih velik
  // gumb Nazaj in gumba +/−, ker povečava z dvema prstoma starejšim pogosto ne uspe.
  export let simple: boolean = false;
  export let onBack: (() => void) | null = null;

  let mapRef: any;
  let sheetRef: any;
  let shapesMap: Map<number, Shape> | null = null;
  let activeShapes: (Shape & { color: string })[] = [];
  let vehicleShapes: (Shape & { color: string })[] = [];
  let synthVehicles: Vehicle[] = [];
  let vehicleTimer: ReturnType<typeof setInterval> | null = null;
  let selectedVehicle: Vehicle | null = null;
  let selectedLive: LiveVehicle | null = null;
  // Postaja, s katere je uporabnik skocil na avtobus. Brez tega se je izbira izgubila
  // in postajo je bilo treba znova poiskati na karti.
  let stopBeforeVehicle: Stop | null = null;
  let liveArrivals: StopArrival[] = [];
  let liveArrivalsLoading = false;
  let liveArrivalsTimer: ReturnType<typeof setInterval> | null = null;
  // ETA izbranega busa do njegove NextStopPointId — vlečemo iz GetArrivalsForStopPoint
  // (isti endpoint kot postajni pogled) in filtriramo po busCode. S tem ETA v bus detail
  // top card vedno ustreza ETA-u, ki bi ga user videl v stop view-u → odpravi dvojnost
  // med OBA endpointoma (/GetActiveDeviceDetails vs /GetArrivalsForStopPoint).
  let vehicleArrival: StopArrival | null = null;
  let vehicleArrivalTimer: ReturnType<typeof setInterval> | null = null;
  let planExpanded = false;
  let stopTimetableOpen = false;
  let lineTimetableOpen = false;
  let lineTimetableRoute: any = null;
  let lineTimetableDir = 0;
  let lineTimetableStopId: number | null = null;
  // Snapshot pogleda pred izbiro postaje — ob deselect vrnemo uporabnika na prejšnji zoom/center.
  // Ohranjen ob preklapljanju med postajami; počiščen šele ko ni več nobena izbrana.
  let prevView: { lat: number; lon: number; zoom: number } | null = null;
  // Pin mode: aktiviran s tap-om na pin FAB (levo spodaj). Pokaže križ na sredini karte
  // + zamenja FAB-e na "Potrdi" / "Prekliči". Drugi tap na Potrdi zabije pin na center.
  let pinMode = false;

  // MBajk: podatki tečejo samo, dokler je Karta odprta in sloj vklopljen.
  let selectedBike: BikeStation | null = null;
  let stopBikes: (() => void) | null = null;
  // Med prikazom poti je sloj skrit — takrat tudi ne poizvedujemo.
  $: bikesWanted = $showBikes && !activePlan;
  $: if (bikesWanted && !stopBikes) stopBikes = startBikes();
  $: if (!bikesWanted && stopBikes) { stopBikes(); stopBikes = null; selectedBike = null; }
  let backBike: BackRelease | null = null;
  $: if (selectedBike && !backBike) {
    backBike = pushBack(() => selectedBike = null);
  } else if (!selectedBike && backBike) {
    const r = backBike; backBike = null; r();
  }
  // Kartica postaje kaže sveže številke, ne tistih ob tapu.
  $: if (selectedBike) selectedBike = $bikeStations.find(b => b.id === selectedBike!.id) ?? selectedBike;
  $: nearBike = selectedStop && $showBikes ? nearestBikeStation($bikeStations, selectedStop.lat, selectedStop.lon) : null;
  $: if (selectedStop || selectedVehicle || activePlan) selectedBike = null;
  // Obratno od »MBajk v bližini«: najbližje avtobusno postajališče izbrane postaje MBajk.
  $: bikeNearStop = selectedBike && gtfs ? nearestStops(gtfs.stops, selectedBike, 1)[0] ?? null : null;
  function selectBike(b: BikeStation) {
    onStopChange(null);
    if (selectedVehicle) closeVehicle();
    selectedBike = b;
  }
  $: if (selectedStop || activePlan || selectedVehicle) pinMode = false;

  // Sistemski "nazaj" zapira poglede tega zaslona (bus detail, vozni redi, share)
  // namesto izhoda iz aplikacije. Vzorec: ob odprtju pushBack(close), ob ročnem
  // zaprtju release(); če je zaprl back gumb, je release no-op.
  let backVehicle: BackRelease | null = null;
  $: if (selectedVehicle && !backVehicle) {
    backVehicle = pushBack(() => backToStop());
  } else if (!selectedVehicle && backVehicle) {
    const r = backVehicle; backVehicle = null; r();
  }
  let backStopTt: BackRelease | null = null;
  $: if (stopTimetableOpen && !backStopTt) {
    backStopTt = pushBack(() => stopTimetableOpen = false);
  } else if (!stopTimetableOpen && backStopTt) {
    const r = backStopTt; backStopTt = null; r();
  }
  let backLineTt: BackRelease | null = null;
  $: if (lineTimetableOpen && !backLineTt) {
    backLineTt = pushBack(() => lineTimetableOpen = false);
  } else if (!lineTimetableOpen && backLineTt) {
    const r = backLineTt; backLineTt = null; r();
  }
  let backShare: BackRelease | null = null;
  $: if (shareDialogOpen && !backShare) {
    backShare = pushBack(() => shareDialogOpen = false);
  } else if (!shareDialogOpen && backShare) {
    const r = backShare; backShare = null; r();
  }

  function openLineTimetable(route: any, dir = 0, stopId: number | null = null) {
    lineTimetableRoute = route;
    lineTimetableDir = dir;
    lineTimetableStopId = stopId;
    lineTimetableOpen = true;
  }

  // Smer linije za živ prihod — prej je klik na živ prihod vedno odprl smer 0,
  // tudi ko je bus vozil v nasprotno (LineDescription ≈ GTFS trip headsign).
  // Najprej odloči vozni red: smer, v kateri ima to postajališče današnji odhod ob uri
  // prihoda po voznem redu. Opis smeri iz OBA se z opisom iz voznega reda ne ujame vedno;
  // takrat je bila smer 0, na 28 postajališčih, ki ju linija obišče v obe smeri, napačna
  // (zvonec je predizpolnil nasprotno smer; pregled 12.10.2026). Opis je le še odločevalec.
  function dirForArrival(a: StopArrival, routeId: number, stopId: number | null = null): number {
    if (!gtfs) return 0;
    const hs = a.headsign.trim().toLowerCase();
    const byHs = hs ? gtfs.trips.find(t => t.route === routeId && t.headsign.trim().toLowerCase() === hs) : undefined;
    if (stopId != null && a.arrivalTime) {
      const sec = hmToSec(a.arrivalTime);
      const active = todayServiceIds(gtfs, nowMb());
      const dirs = new Set<number>();
      for (const t of gtfs.trips) {
        if (t.route !== routeId || !active.has(t.service)) continue;
        for (let i = 0; i < t.stops.length - 1; i++) {
          if (t.stops[i][0] === stopId && Math.abs(t.stops[i][2] - sec) < 60) { dirs.add(t.dir); break; }
        }
      }
      if (dirs.size === 1) return [...dirs][0];
      if (dirs.size > 1 && byHs && dirs.has(byHs.dir)) return byHs.dir;
    }
    return byHs?.dir ?? 0;
  }
  let tick30 = 0;
  let tick30Timer: ReturnType<typeof setInterval> | null = null;

  onMount(async () => {
    // Napaka shapes.json NE sme ustaviti živih podatkov — prej je throw tu
    // tiho preskočil refreshSynth/startPolling in karta je ostala mrtva.
    try { shapesMap = await loadShapes(); } catch { shapesMap = null; }
    refreshSynth();
    vehicleTimer = setInterval(refreshSynth, 10_000);
    tick30Timer = setInterval(() => tick30++, 30_000);
    startPolling();
  });
  onDestroy(() => {
    if (vehicleTimer) clearInterval(vehicleTimer);
    if (tick30Timer) clearInterval(tick30Timer);
    if (liveArrivalsTimer) clearInterval(liveArrivalsTimer);
    if (vehicleArrivalTimer) clearInterval(vehicleArrivalTimer);
    stopPolling();
    stopBikes?.();
    // Karta se zapre, medtem ko je odprt bus, vozni red ali iskanje (preprost pogled
    // ima svoj gumb Nazaj): brez tega bi njihovi vnosi v zgodovini ostali in bi
    // sistemski "nazaj" nekajkrat ne naredil ničesar. Od najnovejšega navzdol, da
    // je vsak ob sprostitvi na vrhu.
    [backSearch, backShare, backLineTt, backStopTt, backVehicle, backBike]
      .filter((r): r is BackRelease => !!r)
      .sort((a, b) => b.id - a.id)
      .forEach(r => r());
  });

  // Ko user izbere živ bus, potegnemo arrivals za njegov nextStopPointId in najdemo
  // vrstico s tem busCode. Auto-refresh vsakih 15 s (enako kot postajni view). Ta ETA
  // je authoritative za top card — odpravi neujemanje z stop view-om.
  let vehicleArrivalAt = 0;
  async function refreshVehicleArrival(live: LiveVehicle) {
    if (document.hidden) return; // app v ozadju — ne troši proxy kvote
    if (live.nextStopPointId == null || !live.busCode) return;
    try {
      const arr = await fetchArrivalsForStopPoint(live.nextStopPointId);
      // Še vedno isti bus? (lahko se je user že preklopil)
      if (selectedLive?.deviceId !== live.deviceId) return;
      vehicleArrival = arr.find(a => a.busCode === live.busCode) ?? null;
      vehicleArrivalAt = Date.now();
    } catch {
      // Ob napaki ostane zadnji ETA le, dokler je svež; potem »—« namesto zlaganega
      // »čez 4 min« (pregled 12.10.2026).
      if (Date.now() - vehicleArrivalAt > LIVE_FRESH_MS) vehicleArrival = null;
    }
  }

  // Novo poizvedovanje samo ob drugem vozilu ali drugem naslednjem postajališču. Prej se
  // je blok sprožil ob vsakem pollu (30 s), ker poll zamenja objekt `selectedLive`:
  // »Naslednja postaja … čez N min« je za hip pokazala »—« (pregled 12.10.2026).
  let vehicleArrivalKey = '';
  $: {
    const key = selectedLive ? `${selectedLive.deviceId}|${selectedLive.nextStopPointId ?? ''}` : '';
    if (key !== vehicleArrivalKey) {
      vehicleArrivalKey = key;
      if (vehicleArrivalTimer) { clearInterval(vehicleArrivalTimer); vehicleArrivalTimer = null; }
      vehicleArrival = null;
      vehicleArrivalAt = 0;
      if (selectedLive) {
        const lv = selectedLive;
        refreshVehicleArrival(lv);
        vehicleArrivalTimer = setInterval(() => refreshVehicleArrival(lv), 15_000);
      }
    }
  }

  // Za katero postajališče je odgovor že prišel: »Nalagam …« samo pred prvim odgovorom.
  // Po dolžini seznama je na končni postaji (prazen filtriran seznam) utripalo vsakih 15 s.
  let arrivalsFor: number | null = null;
  let liveArrivalsAt = 0;
  async function refreshArrivals(stopId: number) {
    if (document.hidden) return; // app v ozadju — ne troši proxy kvote
    liveArrivalsLoading = arrivalsFor !== stopId;
    try {
      const arr = await fetchArrivalsForStopPoint(stopId);
      // Avtobus, ki se tu konča, ni odhod (seznam, »Čakanje« in branje jemljejo od tu).
      if (selectedStop?.id === stopId) {
        liveArrivals = gtfs ? liveDepartures(gtfs, stopId, arr) : arr;
        arrivalsFor = stopId;
        liveArrivalsAt = Date.now();
      }
    } catch {
      // Zadnji živi prihodi veljajo le dve minuti (kot na Domu): prej so ob izpadu ostali
      // za vedno, »čez 4 min, V živo« tudi 10 min pozneje. Nato se pokaže vozni red.
      if (selectedStop?.id === stopId && Date.now() - liveArrivalsAt > LIVE_FRESH_MS) liveArrivals = [];
    } finally {
      liveArrivalsLoading = false;
    }
  }

  function refreshSynth() {
    if (!gtfs) return;
    synthVehicles = activeVehicles(gtfs, nowMb());
  }

  // Real vozila iz Marprom Trak8 OBA (vsakih 30 s). Ikona na karti sledi raw OBA GPS-u.
  // Prejšnja "schedule + anchor" hibridna interpolacija je odstranjena (v0.8.0) — povzročala
  // je drift med ikono in dejansko OBA pozicijo, ko je bus odstopal od voznega reda.
  $: live = $liveVehicles;
  $: smoothed = $smoothedVehicles;
  $: staleSec = $liveStaleSec;
  $: routeIdByShort = gtfs
    ? new Map(gtfs.routes.map(r => [r.short.toLowerCase(), r.id]))
    : new Map<string, number>();

  $: smoothedById = new Map(smoothed.map(s => [s.deviceId, s]));

  // Osveži izbran živ bus iz vsakega polla — sicer detail pogled (pozicija,
  // nextStopPointId, headsign) zamrzne na stanju ob tapu. Identity guard
  // (fresh !== selectedLive) prepreči neskončno reaktivno zanko.
  $: if (selectedLive) {
    const fresh = live.vehicles.find(v => v.deviceId === selectedLive!.deviceId);
    if (fresh && fresh !== selectedLive) selectedLive = fresh;
  }
  $: if (selectedVehicle && selectedLive) {
    const dv = liveDisplay.find(d => d.tripId === selectedLive!.deviceId);
    if (dv && dv !== selectedVehicle) selectedVehicle = dv;
  }
  $: liveDisplay = live.vehicles.map(v => {
    const gtfsRouteId = routeIdByShort.get(v.lineCode.toLowerCase());
    const sm = smoothedById.get(v.deviceId);
    return {
      tripId: v.deviceId,
      routeId: gtfsRouteId ?? v.routeId,
      routeShort: v.lineCode,
      headsign: v.headsign,
      lat: sm?.displayLat ?? v.lat,
      lon: sm?.displayLon ?? v.lon,
      bearing: sm?.bearing ?? 0,
      color: gtfsRouteId != null ? routeColor(gtfsRouteId) : v.color,
      nextStopId: v.nextStopPointId ?? -1,
      dwelling: false,
    } as Vehicle;
  });
  // staleSec zdaj dejansko raste (ticker v realtime.ts) — ob izpadu OBA po 90 s
  // preklopimo na sintetične buse namesto prikazovanja zamrznjenih GPS pozicij.
  $: isLive = live.vehicles.length > 0 && staleSec < 90;
  $: vehicles = isLive ? liveDisplay : synthVehicles;

  // React to incoming selectedStop / activePlan
  $: handleStopChange(selectedStop);
  // Seq guard: hitri preklop med postajami sproži dve prekrivajoči se async
  // izvedbi — starejša po await-ih ne sme prepisati novejšega stanja.
  let stopChangeSeq = 0;
  async function handleStopChange(s: Stop | null) {
    const seq = ++stopChangeSeq;
    if (liveArrivalsTimer) { clearInterval(liveArrivalsTimer); liveArrivalsTimer = null; }
    liveArrivals = [];
    arrivalsFor = null;
    if (s) {
      selectedVehicle = null;
      await tick();
      if (seq !== stopChangeSeq) return;
      // Posnami trenutni pogled pred prvim flyTo — samo ob prvi izbiri (ne prepiši pri preklopu
      // med postajami), da deselect vedno vrne na izvirno stanje karte.
      if (!prevView && mapRef) {
        const c = mapRef.getCenter();
        if (c) prevView = { lat: c.lat, lon: c.lon, zoom: mapRef.getZoom() };
      }
      // Začetni flyTo na nižji zoom (14) — uporabnik hoče pregled okolice, ne bližnji pogled.
      mapRef?.flyTo(s.lat, s.lon, 14);
      sheetRef?.setSnap(STOP_SNAP);
      refreshArrivals(s.id);
      liveArrivalsTimer = setInterval(() => refreshArrivals(s.id), 15_000);
      if (!gtfs) return;
      const combos = shapesForStop(gtfs, s.id);
      let shMap: Map<number, Shape>;
      try { shMap = await loadShapes(); } catch { return; }
      if (seq !== stopChangeSeq) return;
      activeShapes = combos
        .map(c => { const sh = shMap.get(c.shape); return sh ? { ...sh, color: routeColor(c.route) } : null; })
        .filter((x): x is Shape & { color: string } => !!x);
      // Po nalaganju linij: fit bounds, da uporabnik vidi celotno traso vseh linij iz te postaje
      // (omejeno na ~13 zoom da se Maribor vidi kot celota).
      if (activeShapes.length > 0) {
        const coords: [number, number][] = [[s.lon, s.lat]];
        for (const sh of activeShapes) for (const [lat, lon] of sh.pts) coords.push([lon, lat]);
        mapRef?.fitBounds(coords, 13);
      }
    } else {
      activeShapes = [];
      // Ce je hkrati izbran avtobus, je postajo pocistil skok nanj (tapArrivalBus /
      // onVehicleTap) in list je bil ravnokar odprt na snap 1. Brez tega pogoja ga ta
      // reaktivni blok takoj zapre in podrobnosti avtobusa se sploh ne prikazejo.
      if (!selectedVehicle) sheetRef?.setSnap(0);
      // Vrni na prejšnji pogled, razen če je zdaj aktiven plan ali izbrano vozilo —
      // oba imata lastni flyTo/fitBounds, ki bi se sicer sprl s tem restore-om.
      if (prevView && !activePlan && !selectedVehicle) {
        mapRef?.flyTo(prevView.lat, prevView.lon, prevView.zoom);
      }
      prevView = null;
    }
  }

  // Kartica izbrane poti je zgoraj in je z gumbom »Vsi predlogi« višja: s stalnim
  // odmikom 80 px je prekrila začetek pešpoti (ponovna ocena 05.10.2026). Odmik je
  // zato spodnji rob kartice; spodaj je med prikazom poti samo vrstica zavihkov.
  let planCardEl: HTMLDivElement | null = null;
  // --tabbar-space je calc() z env() in getPropertyValue ga ne izračuna; izmeri ga element.
  // V Preprostem pogledu z gumbom za vrnitev je za 84 px višji (:root.mm-simple-back).
  function tabbarSpacePx(): number {
    const el = document.createElement('div');
    el.style.cssText = 'position:absolute;visibility:hidden;pointer-events:none;height:var(--tabbar-space)';
    document.body.appendChild(el);
    const h = el.offsetHeight;
    el.remove();
    return h || 96;
  }
  $: if (activePlan) {
    requestAnimationFrame(() => {
      if (!activePlan) return; // plan lahko izgine pred izvedbo frame-a
      const all = activePlan.geoms.flatMap(g => g.coords);
      const top = planCardEl ? planCardEl.offsetTop + planCardEl.offsetHeight + 24 : 80;
      if (all.length) mapRef?.fitBounds(all, 16, { top, bottom: tabbarSpacePx() + 24 });
      sheetRef?.setSnap(0);
    });
    selectedVehicle = null;
    planExpanded = false;
    onStopChange(null);
  }

  function onVehicleTap(idx: number) {
    const v = shownVehicles[idx];
    if (!v) return;
    stopBeforeVehicle = selectedStop;
    selectedVehicle = v;
    selectedLive = isLive ? (live.vehicles.find(lv => lv.deviceId === v.tripId) ?? null) : null;
    onStopChange(null);
    showLine(v, v.lat, v.lon);
    sheetRef?.setSnap(sheetOpenSnap);
  }

  // Kamera zajame izbrani avtobus in ostale avtobuse iste linije; brez drugih
  // avtobusov ostane približan pogled na izbranega.
  function showLine(v: Vehicle, lat: number, lon: number) {
    const others = vehicles.filter(o => o.routeShort === v.routeShort && o.tripId !== v.tripId);
    if (others.length === 0) { mapRef?.flyTo(lat, lon, 16); return; }
    mapRef?.fitBounds([[lon, lat], ...others.map(o => [o.lon, o.lat] as [number, number])], 15);
  }

  // Višina lista ob izbiri postaje ali avtobusa (indeks v `snaps` od BottomSheet).
  // Postaja vedno skoraj čez cel zaslon (Matej: odhodi so tisto, kar hočeš videti;
  // traso vidiš, ko list povlečeš dol). Avtobus v običajnem pogledu do polovice, da
  // je vožnja na karti vidna; v preprostem skoraj cel zaslon (starejši hočejo
  // videti čim več naenkrat).
  const STOP_SNAP = 2;
  $: sheetOpenSnap = simple ? 2 : 1;

  // Klik na vrstico v seznamu prihodov postaje → pokaži ta bus na karti in
  // odpri vehicle detail sheet. Bus poišče po busCode v trenutnih OBA vozilih.
  function tapArrivalBus(busCode: string) {
    if (!busCode) return;
    const lv = live.vehicles.find(v => v.busCode === busCode);
    if (!lv) { flashToast(tr('Avtobusa trenutno ni v živo')); return; }
    const dv = liveDisplay.find(d => d.tripId === lv.deviceId);
    if (!dv) return;
    stopBeforeVehicle = selectedStop;
    selectedVehicle = dv;
    selectedLive = lv;
    onStopChange(null);
    const sm = smoothedById.get(lv.deviceId);
    showLine(dv, sm?.displayLat ?? lv.lat, sm?.displayLon ?? lv.lon);
    sheetRef?.setSnap(sheetOpenSnap);
  }
  function closeVehicle() {
    stopBeforeVehicle = null;
    selectedVehicle = null;
    selectedLive = null;
    followBus = false;
    sheetRef?.setSnap(0);
  }

  // Vrnitev na postajo, s katere smo prisli. Uporablja jo gumb v listu in sistemski
  // "nazaj"; ce postaje ni (avtobus izbran neposredno na karti), se list samo zapre.
  // handleStopChange ob izbiri postaje sam pocisti selectedVehicle.
  function backToStop() {
    const s = stopBeforeVehicle;
    if (!s) { closeVehicle(); return; }
    stopBeforeVehicle = null;
    selectedLive = null;
    followBus = false;
    onStopChange(s);
  }

  // Krožno navigacijo: iz bus detail v postajni pogled. handleStopChange poskrbi za
  // vse ostalo (clear selectedVehicle, flyTo, arrivals polling, shapes fitBounds).
  // selectedLive clearamo ročno, da ustavi vehicleArrival poll v reactive bloku.
  function jumpToStopFromBus(s: Stop) {
    stopBeforeVehicle = null;
    selectedLive = null;
    followBus = false;
    onStopChange(s);
  }

  let followBus = false;
  // Sledim: ko je vklopljen in imamo vozilo, vsako 1 s (smoothed tick) recenter mapo.
  // selectedVehicle.tripId je deviceId za live; uskladi z $smoothedVehicles.
  $: if (followBus && selectedVehicle && $smoothedVehicles.length > 0) {
    const sm = $smoothedVehicles.find(s => s.deviceId === selectedVehicle!.tripId);
    const lat = sm?.displayLat ?? selectedVehicle.lat;
    const lon = sm?.displayLon ?? selectedVehicle.lon;
    mapRef?.panTo(lat, lon);
  }

  function onMapLongPress(lat: number, lon: number) {
    if ('vibrate' in navigator) navigator.vibrate(25);
    onLongPressDest(lat, lon);
  }

  // Pri izbrani postaji skrijemo ostala postajališča, ki niso na teh linijah.
  // Brez izbire → pokaži vse.
  $: visibleStopIds = gtfs && selectedStop ? stopsOnSameRoutes(gtfs, selectedStop.id) : null;
  $: visibleStops = visibleStopIds && gtfs
    ? gtfs.stops.filter(s => visibleStopIds!.has(s.id))
    : (gtfs?.stops ?? []);

  // Filter vehicles (match by routeShort → deluje za sintetične in žive vozila)
  $: selectedRouteShorts = gtfs && selectedStop
    ? new Set(shapesForStop(gtfs, selectedStop.id).map(c => gtfs.routes.find(r => r.id === c.route)?.short).filter(Boolean) as string[])
    : null;
  $: shownVehicles = selectedRouteShorts
    ? vehicles.filter(v => selectedRouteShorts!.has(v.routeShort))
    : selectedVehicle
      // Izbran avtobus: vsi avtobusi iste linije, izbrani poudarjen (Matej 04.11.2026:
      // »označi linijo in vse ostale avtobuse na tej liniji, da imam pregled«).
      ? vehicles.filter(v => v.routeShort === selectedVehicle!.routeShort)
          .map(v => ({ ...v, selected: v.tripId === selectedVehicle!.tripId }))
      : vehicles;

  // Eksplicitni parametri namesto comma-operator trika — TS-čisto in jasna odvisnost od tick30.
  function calcDepartures(g: GTFS | null, s: Stop | null, _tick: number) {
    return g && s ? upcomingDepartures(g, s.id, nowMb(), 5) : [];
  }
  $: departures = calcDepartures(gtfs, selectedStop, tick30);
  // Ko danes ni več odhodov, poišči prvi odhod naslednjega dne s prometom —
  // sicer je "Danes ni več odhodov s tega postajališča" slepa ulica.
  $: nextDayDep = (gtfs && selectedStop && departures.length === 0 && liveArrivals.length === 0)
    ? nextServiceDeparture(gtfs, selectedStop.id)
    : null;
  // Minute do prihoda od absolutnega pričakovanega časa (F7); tick30 poganja odštevanje.
  function etaRow(a: StopArrival, _t: number): number { return etaNowMin(a); }
  $: nextWait = liveArrivals.length > 0
    ? etaRow(liveArrivals[0], tick30)
    : (departures[0]?.minutesFromNow ?? null);
  $: walkToStopMin = (hasGeo && selectedStop) ? walkMinutes(origin, selectedStop) : null;
  $: leaveInMin = (walkToStopMin != null && nextWait != null) ? nextWait - walkToStopMin : null;
  // Nasvet "kreni čez 277 minut" nima vsebine — odštevalnik ima smisel le blizu odhoda.
  $: showLeaveHint = leaveInMin != null && leaveInMin <= LEAVE_HINT_MAX_MIN;
  $: isFav = selectedStop ? $favStops.has(selectedStop.id) : false;

  // Vehicle trip info
  $: planSummary = activePlan ? (() => {
    const walkM = activePlan.plan.legs.reduce((a, l) => a + (l.kind === 'walk' ? l.meters : 0), 0);
    // Car-equivalent razdalja (detour factor 1.3 nad zračno linijo)
    const driveKm = haversineM(activePlan.from.lat, activePlan.from.lon, activePlan.to.lat, activePlan.to.lon) * 1.3 / 1000;
    return {
      transfers: activePlan.plan.transfers ?? Math.max(0, activePlan.plan.legs.filter(l => l.kind === 'bus').length - 1),
      walkM,
      walkMin: Math.round(activePlan.plan.legs.reduce((a, l) => a + (l.kind === 'walk' ? l.sec : 0), 0) / 60),
      rideMin: Math.round(activePlan.plan.legs.reduce((a, l) => a + (l.kind === 'bus' ? (l.arrSec - l.depSec) : 0), 0) / 60),
      busCount: activePlan.plan.legs.filter(l => l.kind === 'bus').length,
      kcal: Math.round((walkM / 1000) * 50),       // ~50 kcal/km za počasno hojo (2 km/h)
      co2SavedKg: Math.round(driveKm * 0.150 * 10) / 10, // 150 g/km → kg, 1 decimalka
      driveKm: Math.round(driveKm * 10) / 10,
    };
  })() : { transfers: 0, walkM: 0, walkMin: 0, rideMin: 0, busCount: 0, kcal: 0, co2SavedKg: 0, driveKm: 0 };

  // Odhod in prihod z oznako »jutri« (F6) ter prvi vstop na zložen kartici (F21).
  // tick30: po polnoči »jutri« postane danes.
  function planTimes(p: Plan | null, _t: number) {
    if (!p) return null;
    const first = p.legs.find(l => l.kind === 'bus');
    // »jutri« ali izbrani dan (»v nedeljo«); pri istem dnevu odhoda in prihoda enkrat zadošča.
    const depD = planDayWord(p.depSec, p.baseDay);
    const arrD = planDayWord(p.arrSec, p.baseDay);
    return {
      dep: fmtTime(p.depSec) + (depD ? ' ' + depD : ''),
      arr: fmtTime(p.arrSec) + (arrD && arrD !== depD ? ' ' + arrD : ''),
      depD, arrD: arrD !== depD ? arrD : '',
      firstStop: first && first.kind === 'bus' ? first.from.name : null,
      firstLine: first && first.kind === 'bus' ? first.route.short : null,
    };
  }
  $: planT = planTimes(activePlan?.plan ?? null, tick30);

  function haversineM(lat1: number, lon1: number, lat2: number, lon2: number): number {
    const R = 6371000;
    const toRad = (x: number) => (x * Math.PI) / 180;
    const dLat = toRad(lat2 - lat1);
    const dLon = toRad(lon2 - lon1);
    const s = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(s));
  }

  // Matcha GTFS trip za izbrano vozilo — za sintetična po ID-ju, za žive preko
  // heuristike (linija + headsign + najbližja postaja busu). tick30 dependency:
  // heuristika je časovno odvisna (nowSec), brez nje je bil match zamrznjen na tap.
  function calcVehTrip(g: GTFS | null, v: Vehicle | null, lv: LiveVehicle | null, _tick: number): Trip | null {
    if (!g || !v) return null;
    const syn = g.trips.find(t => t.id === v.tripId);
    if (syn) return syn;
    if (!lv) return null;
    const now = nowMb();
    const nowSec = now.getHours() * 3600 + now.getMinutes() * 60 + now.getSeconds();
    return findTripForLiveBus({
      lineCode: lv.lineCode,
      headsign: lv.headsign,
      lat: lv.lat,
      lon: lv.lon,
    }, nowSec, precomputeVehiclesIndexes(g, now));
  }
  $: vehTrip = calcVehTrip(gtfs, selectedVehicle, selectedLive, tick30);

  // tick30 dependency: odštevalnik minut se je prej izračunal enkrat ob tapu
  // in nikoli več osvežil. Filter izloči postaje, ki jih GTFS lookup ne najde
  // (prej non-null assert → potencialni crash renderja).
  function calcVehNextStops(g: GTFS | null, v: Vehicle | null, trip: Trip | null, _tick: number) {
    if (!g || !v || !trip) return [];
    const nowSec = nowSecMb();
    const stopById = new Map(g.stops.map(s => [s.id, s]));
    // Najprej poskusi po nextStopId (sintetični bus). Če ne ujame (živi bus z OBA ID-jem),
    // vrni geografsko najbližjo postajo + 1 kot "naslednja".
    let idx = trip.stops.findIndex(st => st[0] === v.nextStopId);
    if (idx < 0) {
      const near = nearestTripStopIdx(g, trip, v.lat, v.lon);
      idx = Math.min(trip.stops.length - 1, near + 1);
    }
    if (idx < 0) return [];
    return trip.stops.slice(idx)
      .map(st => ({
        stop: stopById.get(st[0]),
        arr: st[1],
        minutes: Math.max(0, Math.round((st[1] - nowSec) / 60)),
      }))
      .filter((x): x is { stop: Stop; arr: number; minutes: number } => !!x.stop);
  }
  $: vehNextStops = calcVehNextStops(gtfs, selectedVehicle, vehTrip, tick30);

  // Besedila za glasno branje — sestavijo se ob dotiku, iz tega, kar list kaže.
  function stopText(): string {
    if (!selectedStop) return '';
    const rows = liveArrivals.length > 0
      ? liveDepartureRows(liveArrivals, routeIdIndex(gtfs), 5)
      : departures.map(gtfsRow);
    return departuresSpeech([{ name: selectedStop.name, rows, empty: gtfs ? emptyStopSpeech(gtfs, selectedStop.id) : noMoreToday(nextDayDep) }]);
  }
  function vehicleText(): string {
    if (!selectedVehicle) return '';
    return vehicleSpeech({
      line: selectedVehicle.routeShort,
      headsign: selectedVehicle.headsign,
      nextStop: selectedLive ? liveNextStopName : null,
      etaMin: selectedLive ? (vehicleArrival?.etaMin ?? null) : null,
      delayMin: selectedLive ? (vehicleArrival?.delayMin ?? null) : null,
      stops: vehNextStops.map(ns => ({ name: ns.stop.name, sec: ns.arr })),
    });
  }

  // Ime naslednje postaje: prioritetno po OBA nextStopPointId (source of truth za
  // etaMin), fallback na vehNextStops[0]. Prej je top-card kazal samo ETA brez imena
  // → uporabnik ga je asociiral s prvo vrstico spodnjega seznama, kar pa v primeru
  // findIndex-fallbacka ni nujno ista postaja kot tista, na katero se etaMin nanaša.
  $: liveNextStopName = (() => {
    if (!gtfs || !selectedLive) return null;
    const lv = selectedLive;
    if (lv.nextStopPointId != null) {
      const s = gtfs.stops.find(x => x.id === lv.nextStopPointId);
      if (s) return s.name;
    }
    return vehNextStops[0]?.stop.name ?? null;
  })();

  // Naloži shape izbranega vozila za izris celotne linije na karti.
  // Identity guard po await-u: ob hitri menjavi vozil je pozni callback za bus A
  // sicer izrisal linijo A, čeprav je bil izbran že bus B.
  $: {
    if (selectedVehicle && vehTrip && vehTrip.shape != null && gtfs) {
      const shapeId = vehTrip.shape;
      const color = selectedVehicle.color;
      const capturedTripId = selectedVehicle.tripId;
      // Cela linija: vse trase (obe smeri, različice) iste linije, trasa izbrane vožnje zadnja,
      // da je narisana na vrhu.
      const ids = new Set<number>();
      for (const t of gtfs.trips) if (t.route === vehTrip.route && t.shape != null && t.shape !== shapeId) ids.add(t.shape);
      loadShapes().then(sh => {
        const own = sh.get(shapeId);
        if (selectedVehicle?.tripId !== capturedTripId || !own) return;
        const rest = [...ids].map(id => sh.get(id)).filter(Boolean).map(x => ({ ...x!, color }));
        vehicleShapes = [...rest, { ...own, color }];
      }).catch(() => {});
    } else {
      vehicleShapes = [];
    }
  }

  // Oblikovanje časov je skupno (lib/time.ts) — prej so bili v tej datoteki
  // trije neodvisni formati za isto stvar.
  const fmtTime = fmtClock;
  // »HH:MM« iz OBA v sekunde od polnoči (za DepartureTime pri prikazu ure).
  function hmToSec(hm: string): number {
    const [h, m] = (hm || '0:0').split(':').map(Number);
    return (h || 0) * 3600 + (m || 0) * 60;
  }
  function fmtDur(sec: number) { return fmtDuration(sec / 60); }
  function sameCoord(a: { lat: number; lon: number }, b: { lat: number; lon: number }) {
    return Math.abs(a.lat - b.lat) < 0.0001 && Math.abs(a.lon - b.lon) < 0.0001;
  }
  $: isPlanSaved = activePlan
    ? $savedRoutes.some(r => sameCoord(r.from, activePlan!.from) && sameCoord(r.to, activePlan!.to))
    : false;

  // Toast je zdaj skupen (lib/toast.ts) — z gumbom Razveljavi tam, kjer je akcija rušilna.
  const flashToast = (msg: string) => toast.show(msg);

  // Zvezdica ponudi isto izbiro kot »Shrani pot« v načrtovalniku (Matej 4.12.2026): izbrana
  // vožnja ima znan dan in uro odhoda (»Odhod 09:51 jutri«), ki ju pot lahko zapomni.
  const DAY = 86_400;
  let saveAsk = false;
  let saveAskFor: unknown = null;
  $: if (activePlan !== saveAskFor) { saveAsk = false; saveAskFor = activePlan; }
  function planWhen(p: Plan | null | undefined, repeat: 'once' | 'daily'): SavedWhen | undefined {
    const bus = p?.legs.find(l => l.kind === 'bus');
    if (!p || !bus || bus.kind !== 'bus') return undefined;
    // »Odhod« s kartice poti = kdaj kreniti (prvi avtobus − hoja), časi + 24 h na dan od baseDay.
    const leave = Math.floor(p.depSec / 60) * 60;
    const k = Math.floor(leave / DAY);
    const hm = leave - k * DAY;
    const time = `${String(Math.floor(hm / 3600)).padStart(2, '0')}:${String(Math.floor((hm % 3600) / 60)).padStart(2, '0')}`;
    const w: SavedWhen = { repeat, timeMode: 'depart', time, mode: 'all' };
    if (repeat === 'once') {
      const b = p.baseDay ?? dayNum(nowMb());
      w.day = dayNum(new Date(Math.floor(b / 10000), Math.floor(b / 100) % 100 - 1, b % 100 + k, 12));
      w.untilSec = bus.depSec - k * DAY;
    }
    return w;
  }
  $: onceHint = activePlan ? savedWhenLabel(planWhen(activePlan.plan, 'once')) : '';
  $: dailyHint = activePlan ? savedWhenLabel(planWhen(activePlan.plan, 'daily')) : '';
  function savePlan() {
    if (!activePlan) return;
    const match = $savedRoutes.find(r => sameCoord(r.from, activePlan!.from) && sameCoord(r.to, activePlan!.to));
    if (match) {
      const snapshot = { label: match.label, from: match.from, to: match.to, when: match.when };
      savedRoutes.remove(match.id);
      toast.showUndo(tr('Pot odstranjena iz priljubljenih'), () => savedRoutes.add(snapshot));
      return;
    }
    // Pot samo peš nima odhoda, ki bi ga bilo treba zapomniti.
    if (!planWhen(activePlan.plan, 'once')) { savePlanAs(null); return; }
    saveAsk = !saveAsk;
  }
  function savePlanAs(repeat: 'once' | 'daily' | null) {
    saveAsk = false;
    if (!activePlan) return;
    const label = `${activePlan.from.name} → ${activePlan.to.name}`;
    const when = repeat ? planWhen(activePlan.plan, repeat) : undefined;
    savedRoutes.add({ label, from: activePlan.from, to: activePlan.to, ...(when ? { when } : {}) });
    toast.show(tr('Pot shranjena med priljubljene'));
  }

  let shareDialogOpen = false;
  let shareText = '';
  let shareUrl = '';

  // ── Iskanje postaje na karti ──
  // Prej se je do postaje po imenu prišlo samo prek zavihka "Vozni redi";
  // na karti je bil edini vstop tap po pikici.
  let stopSearchOpen = false;
  let stopQuery = '';
  // Brez šumnikov in po besedah, enako kot drugod (evalvacija 04.10.2026, N7).
  $: stopSearchResults = searchStops(gtfs, stopQuery, 20);

  let backSearch: BackRelease | null = null;
  $: if (stopSearchOpen && !backSearch) {
    backSearch = pushBack(() => stopSearchOpen = false);
  } else if (!stopSearchOpen && backSearch) {
    const r = backSearch; backSearch = null; r();
  }

  function openStopSearch() { stopQuery = ''; stopSearchOpen = true; }
  function pickSearchedStop(s: Stop) {
    stopSearchOpen = false;
    selectedVehicle = null;
    selectedLive = null;
    followBus = false;
    onStopChange(s);
  }

  function buildShareInfo(): { title: string; text: string; url: string } {
    const f = activePlan!.from, t = activePlan!.to;
    const url = `${location.origin}${location.pathname}?from=${f.lat.toFixed(5)},${f.lon.toFixed(5)},${encodeURIComponent(f.name)}&to=${t.lat.toFixed(5)},${t.lon.toFixed(5)},${encodeURIComponent(t.name)}`;
    const title = tr('Pot: {from} → {to}', { from: f.name, to: t.name });
    const lines: string[] = [];
    lines.push(`${f.name} → ${t.name}`);
    const pt = planTimes(activePlan!.plan, tick30);
    lines.push(tr('Odhod {dep} · prihod {arr} ({dur})', { dep: pt!.dep, arr: pt!.arr, dur: fmtDur(activePlan!.plan.arrSec - activePlan!.plan.depSec) }));
    if (pt!.firstStop) lines.push(tr('Izhodišče: {stop}', { stop: pt!.firstStop }));
    lines.push(tr('Po voznem redu, zamude niso upoštevane.'));
    const busShorts = activePlan!.plan.legs.filter(l => l.kind === 'bus').map((l: any) => l.route.short);
    if (busShorts.length > 0) lines.push(tr('Linije: {lines}', { lines: busShorts.join(' → ') }));
    if (planSummary.transfers > 0) lines.push(tr('Prestopi: {n}', { n: planSummary.transfers }));
    if (planSummary.walkMin > 0) lines.push(tr('Hoja: {min} min ({m} m)', { min: planSummary.walkMin, m: Math.round(planSummary.walkM) }));
    lines.push('');
    lines.push(tr('Odpri v MoHa Mobil: {url}', { url }));
    return { title, text: lines.join('\n'), url };
  }

  async function sharePlan() {
    if (!activePlan) return;
    const info = buildShareInfo();
    const nav: any = navigator;
    if (nav.share) {
      try {
        await nav.share({ title: info.title, text: info.text, url: info.url });
        return;
      } catch (e: any) {
        if (e && e.name === 'AbortError') return;
      }
    }
    shareText = info.text;
    shareUrl = info.url;
    shareDialogOpen = true;
  }

  async function copyShare(what: 'text' | 'url') {
    const value = what === 'text' ? shareText : shareUrl;
    const nav: any = navigator;
    try {
      if (nav.clipboard?.writeText) {
        await nav.clipboard.writeText(value);
        flashToast(what === 'url' ? tr('Povezava kopirana') : tr('Besedilo kopirano'));
        return;
      }
    } catch {}
    try {
      const ta = document.createElement('textarea');
      ta.value = value;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.focus(); ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      flashToast(ok ? tr('Kopirano') : tr('Kopiranje ni uspelo'));
    } catch {
      flashToast(tr('Kopiranje ni uspelo'));
    }
  }

  const waitLabel = fmtWaitSentence;

  // Čas hoje do postaje + 30 s buffer. Uporablja isto nastavitev hitrosti hoje
  // kot planer (prej hardkodiranih 1,3 m/s — "Kreni" je ignoriral nastavitev).
  // Po ulicah je pot daljša od zračne črte: isti faktor 1,35 kot dostop v načrtovalniku
  // (URBAN_DETOUR v planner.ts). Brez njega je bil »Kreni« do več minut prepozen.
  const WALK_DETOUR = 1.35;
  function walkMinutes(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
    const meters = haversineM(a.lat, a.lon, b.lat, b.lon) * WALK_DETOUR;
    return Math.ceil((meters / getWalkMps() + 30) / 60);
  }
</script>

<svelte:window on:keydown={(e) => {
  if (e.key !== 'Escape') return;
  if (stopSearchOpen) stopSearchOpen = false;
  else if (shareDialogOpen) shareDialogOpen = false;
}} />

<div class="absolute inset-0" class:mm-ms-simple={simple}>
  <MapView bind:this={mapRef}
    stops={visibleStops}
    user={hasGeo ? origin : null}
    selectedId={selectedStop?.id ?? null}
    nearbyIds={[]}
    shapes={activePlan ? [] : [...activeShapes, ...vehicleShapes]}
    planLegs={activePlan?.geoms ?? []}
    planEndpoints={activePlan ? [
      { lat: activePlan.from.lat, lon: activePlan.from.lon, kind: 'origin' as const },
      { lat: activePlan.to.lat, lon: activePlan.to.lon, kind: 'dest' as const },
    ] : []}
    vehicles={shownVehicles}
    vehiclesEstimated={!isLive}
    mapStyle={$mapStyleKind}
    showCrosshair={pinMode}
    onStopTap={(s) => onStopChange(s)}
    onMapTap={() => { if (selectedBike) selectedBike = null; else if (selectedStop) onStopChange(null); else if (selectedVehicle) closeVehicle(); }}
    onMapLongPress={onMapLongPress}
    onVehicleTap={onVehicleTap}
    bikes={$showBikes && !activePlan ? $bikeStations : []}
    onBikeTap={selectBike}
    onUserPan={() => { if (followBus) followBus = false; }} />

  <!-- Active plan floating card (expands inline) -->
  {#if activePlan}
    <div class="absolute left-0 right-0 px-4 z-30" bind:this={planCardEl}
         style="top: calc(env(safe-area-inset-top) + {simple ? '6rem' : '0.75rem'}); max-height: calc(100dvh - env(safe-area-inset-top) - 6.5rem);">
      <div class="surface rounded-2xl border border-base shadow-elev overflow-hidden max-w-screen-sm mx-auto flex flex-col"
           style="max-height: calc(100dvh - env(safe-area-inset-top) - 6.5rem);">
        <!-- »Vsi predlogi« je zunaj kartice z vlogo gumba: gumb v gumbu (axe nested-interactive)
             bralnik zaslona ne zna ponuditi kot ločeno dejanje. -->
        {#if hasAlternatives}
          <div class="px-4 pt-3 shrink-0">
            <button type="button"
                    class="pressable inline-flex items-center gap-1 min-h-[32px] px-2.5 rounded-full border border-base t-footnote"
                    style="background: var(--surface-2)"
                    on:click={onOpenPlanner}
                    aria-label={$t('Nazaj na vse predloge')}>
              <ArrowLeft size={12} /> {$t('Vsi predlogi')}
            </button>
          </div>
        {/if}
        <div class="flex items-stretch shrink-0">
            <span id="mm-plan-akcija" class="sr-only">{planExpanded ? $t('Skrij podrobnosti') : $t('Pokaži podrobnosti')}</span>
          <div class="pressable flex-1 min-w-0 text-left px-4 pb-3 {hasAlternatives ? 'pt-1.5' : 'pt-3'} cursor-pointer"
               on:click={() => planExpanded = !planExpanded}
               on:keydown={(e) => { if (e.key === 'Enter' || e.key === ' ') planExpanded = !planExpanded; }}
               role="button" tabindex="0"
               aria-expanded={planExpanded}
               aria-describedby="mm-plan-akcija">
            <div class="flex items-start gap-3">
              <div class="min-w-0 flex-1">
                <div class="t-footnote text-muted truncate">{activePlan.from.name} → {activePlan.to.name}</div>
                <div class="t-title3 font-semibold">{$t('{dur} · prihod {time}', { dur: fmtDur(activePlan.plan.arrSec - activePlan.plan.depSec), time: planT?.arr ?? fmtTime(activePlan.plan.arrSec) })}</div>
                <!-- Prvo dejanje takoj, brez razširitve (F21): kdaj in kje se pot začne. -->
                {#if planT}
                  <div class="t-callout font-medium mt-0.5">
                    {#if planT.firstStop}{$t('Odhod {time} · vstop: {stop}', { time: planT.dep, stop: planT.firstStop })}{#if planT.firstLine} · {$t('linija {line}', { line: planT.firstLine })}{/if}
                    {:else}{$t('Odhod {time} · peš do cilja', { time: planT.dep })}{/if}
                  </div>
                {/if}
                <div class="t-footnote text-muted mt-0.5">
                  <!-- Pot samo peš: »brez prestopanja« tam ne pove nič (enako kot v načrtovalniku). -->
                  {#if planSummary.busCount === 0}{$t('samo peš, {m} m', { m: Math.round(planSummary.walkM) })}
                  {:else}
                    {#if planSummary.transfers === 0}{$t('brez prestopanja')}{:else}{planSummary.transfers} {plural(planSummary.transfers, ['prestop', 'prestopa', 'prestopi', 'prestopov'], ['change', 'changes'])}{/if}
                    {#if planSummary.walkMin > 0} · {$t('{min} min peš ({m} m)', { min: planSummary.walkMin, m: Math.round(planSummary.walkM) })}{/if}
                  {/if}
                </div>
              </div>
              <div class="shrink-0 self-center transition-transform" style="transform: rotate({planExpanded ? 180 : 0}deg)">
                <ChevronDown size={20} color="var(--text-muted)" />
              </div>
            </div>
            <div class="flex items-center gap-1.5 flex-wrap mt-2">
              <!-- Hoja pod 30 m ni korak (enako kot PlanSteps): sicer čip »0 min« med postajama. -->
              {#each activePlan.plan.legs.filter(l => !(l.kind === 'walk' && l.meters < 30)) as leg, i}
                {#if i > 0}<span class="text-muted">›</span>{/if}
                {#if leg.kind === 'walk'}
                  <span class="inline-flex items-center gap-1 px-2 h-7 rounded-lg surface-2 t-footnote">
                    <Footprints size={14} /> {Math.round(leg.sec / 60)} min
                  </span>
                {:else}
                  <LineBadge short={leg.route.short} routeId={leg.route.id} size="sm" />
                {/if}
              {/each}
            </div>
          </div>
          <div class="flex flex-col border-l border-base shrink-0 {simple ? 'w-16' : 'w-12'}" style="touch-action: manipulation;">
            <button type="button"
                    class="flex-1 min-h-[44px] grid place-items-center border-b border-base"
                    style="touch-action: manipulation; -webkit-tap-highlight-color: rgba(0,0,0,0.08);"
                    on:click|stopPropagation={onClearPlan}
                    aria-label={$t('Počisti pot')}>
              <X size={18} />
            </button>
            <button type="button"
                    class="flex-1 min-h-[44px] grid place-items-center"
                    style="touch-action: manipulation; -webkit-tap-highlight-color: rgba(0,0,0,0.08);"
                    on:click|stopPropagation={savePlan}
                    aria-expanded={isPlanSaved ? undefined : saveAsk}
                    aria-label={isPlanSaved ? $t('Odstrani shranjeno pot') : $t('Shrani pot')}>
              {#key isPlanSaved}
                <Star size={18}
                      fill={isPlanSaved ? 'var(--status-delay)' : 'none'}
                      color={isPlanSaved ? 'var(--status-delay)' : 'var(--text-muted)'} />
              {/key}
            </button>
          </div>
        </div>

        {#if saveAsk && !isPlanSaved}
          <div class="border-t border-base p-1.5 space-y-1" role="group" aria-label={$t('Kako shranim pot?')}>
            <button type="button" style="touch-action: manipulation;"
                    class="pressable w-full text-left min-h-[44px] px-3 py-2 rounded-lg surface-2"
                    on:click|stopPropagation={() => savePlanAs('once')}>
              <div class="t-callout font-semibold">{$t('Samo ta odhod')}</div>
              <div class="t-footnote text-muted">{onceHint}</div>
            </button>
            <button type="button" style="touch-action: manipulation;"
                    class="pressable w-full text-left min-h-[44px] px-3 py-2 rounded-lg surface-2"
                    on:click|stopPropagation={() => savePlanAs('daily')}>
              <div class="t-callout font-semibold">{$t('Vsak dan ob tej uri')}</div>
              <div class="t-footnote text-muted">{dailyHint}</div>
            </button>
            <button type="button" style="touch-action: manipulation;"
                    class="pressable w-full text-left min-h-[44px] px-3 py-2 rounded-lg surface-2"
                    on:click|stopPropagation={() => savePlanAs(null)}>
              <div class="t-callout font-semibold">{$t('Vedno naslednji odhod')}</div>
              <div class="t-footnote text-muted">{$t('Kartica na Domu pokaže prvi avtobus od zdaj')}</div>
            </button>
          </div>
        {/if}

        {#if planExpanded}
          <div class="border-t border-base overflow-y-auto scrollbox" style="flex: 1 1 auto;">
            <div class="p-4">
              <div class="rounded-2xl p-4 mb-4"
                   style="background: linear-gradient(135deg, var(--surface-2), var(--surface-3));">
                <div class="flex items-baseline gap-2">
                  <div class="t-title1 font-bold">{fmtTime(activePlan.plan.depSec)}{#if planT?.depD}<span class="t-callout font-semibold"> {planT.depD}</span>{/if}</div>
                  <div class="t-callout text-muted">→</div>
                  <div class="t-title1 font-bold">{fmtTime(activePlan.plan.arrSec)}{#if planT?.arrD}<span class="t-callout font-semibold"> {planT.arrD}</span>{/if}</div>
                  <div class="ml-auto t-callout font-semibold" style="color: var(--accent)">{fmtDur(activePlan.plan.arrSec - activePlan.plan.depSec)}</div>
                </div>
                <div class="grid grid-cols-3 gap-2 mt-3">
                  <div class="text-center">
                    <div class="t-title3 font-bold">{planSummary.transfers}</div>
                    <div class="t-footnote text-muted">{plural(planSummary.transfers, ['prestop', 'prestopa', 'prestopi', 'prestopov'], ['change', 'changes'])}</div>
                  </div>
                  <div class="text-center">
                    <div class="t-title3 font-bold">{planSummary.walkMin} min</div>
                    <div class="t-footnote text-muted">{$t('peš · {m} m', { m: Math.round(planSummary.walkM) })}</div>
                  </div>
                  <div class="text-center">
                    <div class="t-title3 font-bold">{planSummary.rideMin} min</div>
                    <div class="t-footnote text-muted">{$t('vožnja')}</div>
                  </div>
                </div>
              </div>

              <!-- Koraki pred kalorijami in CO₂: navodila so tisto, kar potnik išče (F21). -->
              <div class="flex items-center justify-between gap-2 mb-2">
                <div class="t-footnote text-muted uppercase tracking-wide">{$t('Pot po korakih')}</div>
                <ReadAloud resetKey={activePlan} text={() => activePlan ? planSpeech(activePlan.plan.legs, activePlan.to.name, activePlan.plan.baseDay ?? null) : ''} />
              </div>
              <div class="surface rounded-2xl border border-base shadow-card px-3 py-3 mb-2">
                <PlanSteps legs={activePlan.plan.legs} ciljIme={activePlan.to.name} baseDay={activePlan.plan.baseDay ?? null} />
              </div>
              <div class="t-footnote text-muted px-1 mb-4">{$t('Po voznem redu, zamude niso upoštevane.')}</div>

              <div class="grid grid-cols-2 gap-3 mb-4">
                <div class="rounded-2xl p-3 flex items-center gap-3"
                     style="background: linear-gradient(135deg, rgba(255,149,0,0.12), rgba(255,149,0,0.04));">
                  <div class="w-10 h-10 rounded-xl grid place-items-center" style="background: var(--status-delay); color: white;">
                    <Flame size={18} />
                  </div>
                  <div class="min-w-0">
                    <div class="t-footnote text-muted">{$t('Ocenjena poraba pri hoji')}</div>
                    <div class="t-title3 font-bold">{planSummary.kcal} kcal</div>
                  </div>
                </div>
                <div class="rounded-2xl p-3 flex items-center gap-3"
                     style="background: linear-gradient(135deg, rgba(52,199,89,0.12), rgba(52,199,89,0.04));">
                  <div class="w-10 h-10 rounded-xl grid place-items-center" style="background: var(--status-ontime); color: white;">
                    <Leaf size={18} />
                  </div>
                  <div class="min-w-0">
                    <div class="t-footnote text-muted">{$t('Z avtom bi izpustil(a)')}</div>
                    <div class="t-title3 font-bold">~{planSummary.co2SavedKg.toLocaleString(locale())} kg CO₂</div>
                  </div>
                </div>
              </div>
              <div class="t-footnote text-muted px-1 mb-3">
                {$t('Razdalja z avtom je ~{km} km.', { km: planSummary.driveKm.toLocaleString(locale()) })}
              </div>
              {#if activePlan?.plan.walkEstimated ?? $walkRoutingDegraded}
                <div class="t-footnote px-1 mb-3 flex items-start gap-1.5" style="color: var(--status-delay)">
                  <TriangleAlert size={14} class="shrink-0 mt-0.5" />
                  <span>{$t('Pešpoti trenutno niso na voljo — časi hoje so ocenjeni po zračni razdalji in so lahko prekratki.')}</span>
                </div>
              {/if}

              <button type="button"
                      class="pressable w-full h-11 rounded-xl surface-2 border border-base mb-4 flex items-center justify-center gap-2"
                      on:click|stopPropagation={sharePlan}>
                <Share2 size={16} />
                <span class="t-callout font-medium">{$t('Deli pot')}</span>
              </button>

            </div>
          </div>
        {/if}
      </div>
    </div>
  {/if}

  <!-- Iskanje postaje po imenu -->
  {#if !activePlan && !simple}
    <button class="pressable absolute z-30 right-4 w-11 h-11 rounded-full surface border border-base shadow-card grid place-items-center"
            style="top: calc(env(safe-area-inset-top) + 0.75rem)"
            on:click={openStopSearch}
            aria-label={$t('Poišči postajališče')}>
      <Search size={18} color="var(--accent)" />
    </button>
  {/if}

  <!-- MBajk: vklop sloja (levo zgoraj, zrcalno z iskanjem) -->
  {#if !activePlan && !simple}
    <button class="pressable absolute z-30 left-4 w-11 h-11 rounded-full surface border border-base shadow-card grid place-items-center"
            style="top: calc(env(safe-area-inset-top) + 0.75rem); {$showBikes ? 'background: #7C3AED; border-color: #7C3AED;' : ''}"
            on:click={() => showBikes.update(v => !v)}
            aria-pressed={$showBikes}
            aria-label={$showBikes ? $t('Skrij postaje MBajk') : $t('Pokaži postaje MBajk')}>
      <Bike size={18} color={$showBikes ? '#ffffff' : 'var(--text-muted)'} />
    </button>
  {/if}

  <!-- MBajk: kartica izbrane postaje -->
  {#if selectedBike && !activePlan}
    <div class="absolute left-0 right-0 px-4 z-30" style="bottom: calc(var(--tabbar-space) + 1rem)">
      <div class="surface rounded-2xl border border-base shadow-float p-4 max-w-screen-sm mx-auto">
        <div class="flex items-start gap-3">
          <div class="w-11 h-11 rounded-xl grid place-items-center shrink-0" style="background: #7C3AED; color: #ffffff">
            <Bike size={20} />
          </div>
          <div class="min-w-0 flex-1">
            <div class="t-footnote text-muted uppercase tracking-wide">{$t('MBajk · izposoja koles')}</div>
            <h2 class="t-headline font-semibold">{selectedBike.name}</h2>
          </div>
          <button class="pressable w-11 h-11 -mt-1 -mr-1 rounded-full surface-2 grid place-items-center shrink-0"
                  on:click={() => selectedBike = null} aria-label={$t('Zapri')}>
            <X size={18} />
          </button>
        </div>
        {#if selectedBike.active}
          <div class="grid grid-cols-2 gap-2 mt-3">
            <div class="surface-2 rounded-xl px-3 py-2">
              <div class="t-title2 font-bold">{selectedBike.bikes}</div>
              <div class="t-footnote text-muted">{plural(selectedBike.bikes, ['prosto kolo', 'prosti kolesi', 'prosta kolesa', 'prostih koles'], ['bike available', 'bikes available'])}</div>
            </div>
            <div class="surface-2 rounded-xl px-3 py-2">
              <div class="t-title2 font-bold">{selectedBike.docks}</div>
              <div class="t-footnote text-muted">{plural(selectedBike.docks, ['prosto stojalo', 'prosti stojali', 'prosta stojala', 'prostih stojal'], ['free dock', 'free docks'])}</div>
            </div>
          </div>
        {:else}
          <div class="t-callout mt-3" style="color: var(--status-delay)">{$t('Postaja trenutno ne deluje.')}</div>
        {/if}
        <div class="t-footnote text-muted mt-3">
          {$t('Prva ura vsake izposoje je brezplačna. Potrebna je registracija (letno 3 €, tedensko 1 €).')}
          {#if $bikesError}<span style="color: var(--status-delay)"> {$t('Podatki so lahko zastareli.')}</span>{/if}
        </div>
        {#if bikeNearStop}
          <button class="pressable w-full mt-3 min-h-[44px] rounded-xl surface-2 border border-base px-3 py-2 flex items-center gap-3 text-left"
                  on:click={() => { const s = bikeNearStop; if (s) onStopChange(s); }}>
            <span class="w-9 h-9 rounded-lg grid place-items-center shrink-0" style="background: var(--accent); color: #ffffff"><Bus size={18} /></span>
            <span class="flex-1 min-w-0">
              <span class="block t-footnote text-muted">{$t('Najbližje postajališče · {m} m', { m: Math.round(bikeNearStop.d / 10) * 10 })}</span>
              <span class="block t-callout font-medium line-clamp-2">{bikeNearStop.name}</span>
            </span>
            <span class="t-callout font-semibold shrink-0" style="color: var(--accent)">{$t('Odhodi')}</span>
          </button>
        {/if}
        <div class="flex gap-2 mt-3">
          <button class="pressable flex-1 min-h-[44px] rounded-xl t-callout font-semibold flex items-center justify-center gap-2"
                  style="background: var(--accent); color: #ffffff"
                  on:click={() => { const b = selectedBike; if (b) onPlanToStop({ id: -1, name: b.name, lat: b.lat, lon: b.lon } as Stop); }}>
            <Navigation size={16} color="#ffffff" /> {$t('Pot do tu')}
          </button>
          <a class="pressable flex-1 min-h-[44px] rounded-xl surface-2 border border-base t-callout font-semibold flex items-center justify-center"
             href="https://www.mbajk.si/sl/offers/groups" target="_blank" rel="noopener">{$t('Registracija')}</a>
        </div>
        <div class="t-footnote text-muted mt-2" style="font-size: 11px">{$t('Podatki: MBajk / JCDecaux')}</div>
      </div>
    </div>
  {/if}

  <!-- Namig za izbiro cilja na karti (nad gumboma levo spodaj) -->
  {#if !simple && !activePlan && !selectedStop && !selectedVehicle && !selectedBike && !pinMode && $hintVisible('map.pin')}
    <div class="absolute z-20 left-4 right-4" style="bottom: calc(var(--tabbar-space) + {hasGeo ? '9.5rem' : '5.5rem'})">
      <div class="max-w-screen-sm mx-auto shadow-card rounded-2xl">
        <Hint id="map.pin" text={$t('Za pot do poljubne točke tapni rdeči gumb z bucikom, premakni karto pod buciko in potrdi.')} />
      </div>
    </div>
  {/if}

  <!-- Live indicator -->
  {#if !activePlan}
    <div class="absolute z-20 pointer-events-none w-max {simple ? 'right-4' : 'left-1/2 -translate-x-1/2'}"
         style="top: calc(env(safe-area-inset-top) + {simple ? '1.25rem' : '0.75rem'})">
      <!-- min-h namesto fiksne višine: daljši napis (ali Večje besedilo) se prelomi znotraj
           kapsule, namesto da bi segel čeznjo; širina ne sme pokriti gumbov ob straneh.
           w-max: absoluten okvir z left-1/2 ima sicer na voljo le pol zaslona, zato se je
           »Ni živih podatkov · vozni red« pri 390 px prelomil, čeprav je prostora dovolj. -->
      <div class="surface rounded-full border border-base shadow-card px-3 py-1 min-h-8 flex items-center gap-2"
           style="max-width: calc(100vw - 10rem);">
        <span class="w-2 h-2 rounded-full"
              style="background: {isLive && staleSec < 30 ? 'var(--status-ontime)' : 'var(--status-delay)'}"></span>
        <span class="t-footnote" style="color: var(--text-muted)">
          {#if isLive}
            {live.vehicles.length} {plural(live.vehicles.length, ['vozilo', 'vozili', 'vozila', 'vozil'], ['bus', 'buses'])} · {staleSec < 2 ? $t('zdaj') : $t('pred {s} s', { s: staleSec })}
          {:else if live.loading}
            {$t('Povezovanje…')}
          {:else if live.error}
            <!-- »Offline« samo, kadar naprava res nima povezave; sicer je padel vir
                 živih podatkov, avtobusi na karti pa so ocenjeni iz voznega reda. -->
            {!$online ? $t('Brez povezave · vozni red') : $t('Ni živih podatkov · vozni red')}
          {:else}
            {$t('Po voznem redu')}
          {/if}
        </span>
      </div>
    </div>
  {/if}

  <!-- Desno spodaj: Načrtuj (normalno) ALI Potrdi (pin mode) -->
  {#if !simple && !activePlan && !selectedStop && !selectedVehicle && !selectedBike}
    {#if pinMode}
      <button class="pressable absolute z-30 right-4 h-14 px-5 rounded-full t-headline shadow-float flex items-center gap-2"
              style="bottom: calc(var(--tabbar-space) + 1.5rem); background: var(--accent); color: #ffffff;"
              on:click={() => { mapRef?.dropPinAtCenter(); pinMode = false; }}
              aria-label={$t('Potrdi lokacijo cilja')}>
        <Check size={18} color="#ffffff" />
        {$t('Potrdi tukaj')}
      </button>
    {:else}
      <button class="pressable absolute z-30 right-4 h-14 px-5 rounded-full t-headline shadow-float flex items-center gap-2"
              style="bottom: calc(var(--tabbar-space) + 1.5rem); background: var(--accent); color: #ffffff;"
              on:click={onOpenPlanner}>
        <Navigation size={18} color="#ffffff" />
        {$t('Načrtuj')}
      </button>
    {/if}
  {/if}

  <!-- Recenter -->
  {#if hasGeo && !activePlan && !selectedBike}
    <button class="pressable absolute z-30 left-4 w-11 h-11 rounded-full surface border border-base shadow-card grid place-items-center"
            style="bottom: calc(var(--tabbar-space) + 1.5rem)"
            on:click={() => mapRef?.flyTo(origin.lat, origin.lon, 15)}
            aria-label={$t('Moja lokacija')}>
      <Navigation size={18} color="var(--accent)" />
    </button>
  {/if}

  <!-- Levo nad Recenter: Pin FAB (vstop v pin mode) ALI Prekliči (izhod) -->
  {#if !simple && !activePlan && !selectedStop && !selectedVehicle && !selectedBike}
    {#if pinMode}
      <button class="pressable absolute z-30 left-4 w-11 h-11 rounded-full surface border border-base shadow-card grid place-items-center"
              style="bottom: calc(var(--tabbar-space) + {hasGeo ? '5.5rem' : '1.5rem'})"
              on:click={() => pinMode = false}
              aria-label={$t('Prekliči izbiro cilja')}>
        <X size={18} color="var(--text)" />
      </button>
    {:else}
      <button class="pressable absolute z-30 left-4 w-11 h-11 rounded-full shadow-card grid place-items-center"
              style="bottom: calc(var(--tabbar-space) + {hasGeo ? '5.5rem' : '1.5rem'}); background: var(--accent); color: #ffffff"
              on:click={() => pinMode = true}
              aria-label={$t('Izberi cilj na karti')}>
        <MapPin size={18} color="#ffffff" />
      </button>
    {/if}
  {/if}

  <!-- Preprost pogled: velik gumb Nazaj (levo zgoraj) in +/− (desno) -->
  {#if simple}
    <!-- Ob odprtem listu ga skrij: list je čez skoraj cel zaslon in ima svoj "Zapri". -->
    {#if onBack && !selectedStop && !selectedVehicle}
      <button type="button" class="pressable absolute z-40 left-4 mm-ms-back shadow-card"
              style="top: calc(env(safe-area-inset-top) + 0.75rem)"
              on:click={onBack}>
        <ArrowLeft size={26} strokeWidth={2.25} /> {$t('Nazaj')}
      </button>
    {/if}
    <!-- Razprta kartica poti gre čez sredino karte — takrat gumba ne smeta ležati nanjo. -->
    {#if !planExpanded}
    <div class="absolute z-30 right-4 flex flex-col gap-3" style="top: 40%; transform: translateY(-50%);">
      <button type="button" class="pressable mm-ms-zoom shadow-card" on:click={() => mapRef?.zoomBy(1)} aria-label={$t('Povečaj karto')}>
        <Plus size={30} strokeWidth={2.5} />
      </button>
      <button type="button" class="pressable mm-ms-zoom shadow-card" on:click={() => mapRef?.zoomBy(-1)} aria-label={$t('Pomanjšaj karto')}>
        <Minus size={30} strokeWidth={2.5} />
      </button>
    </div>
    {/if}
  {/if}

  <!-- Contextual bottom sheet -->
  <BottomSheet bind:this={sheetRef} snaps={[0.0, 0.50, 0.92]} snapIndex={0}>
    <!-- Spodnji odmik raste z --tabbar-space (gumb "Nazaj na preprost pogled" nad zavihki). -->
    <div class="px-4 pb-28 max-w-screen-sm mx-auto" style="padding-bottom: max(7rem, calc(var(--tabbar-space) + 2.5rem));">

      {#if selectedStop}
        <!-- Naslov v svoji vrstici, akcije pod njim: s 44 px tarčami so štirje gumbi
             odjedli toliko širine, da so se daljša imena postaj obrezala na tretjini. -->
        <div class="mb-3">
          <div class="t-footnote text-muted uppercase tracking-wide">{$t('Postajališče')}</div>
          <h2 class="t-title2 font-semibold">{selectedStop.name}</h2>
          {#if selectedStop.code}<div class="t-footnote text-muted">{selectedStop.code}</div>{/if}
          {#if simple}
            <!-- Preprost pogled: gumbi z napisi (ikona sama ni razumljiva), 64 px, v dveh stolpcih. -->
            <div class="grid grid-cols-2 gap-2 mt-3">
              <!-- Preberi na glas prvi (zgoraj levo), kot v listu avtobusa. -->
              <ReadAloud variant="big" wide resetKey={selectedStop.id} text={stopText} />
              <button type="button" class="pressable mm-ms-act mm-ms-act-accent" on:click={() => onPlanToStop(selectedStop!)}>
                <Navigation size={22} /> {$t('Pot do postajališča')}
              </button>
              <button type="button" class="pressable mm-ms-act" on:click={() => favStops.toggle(selectedStop!.id)}>
                <Star size={22} fill={isFav ? 'var(--status-delay)' : 'none'} color={isFav ? 'var(--status-delay)' : 'currentColor'} />
                {isFav ? $t('Shranjeno med moje') : $t('Shrani med moje')}
              </button>
              <button type="button" class="pressable mm-ms-act" on:click={() => onStopChange(null)}>
                <X size={22} strokeWidth={2.5} /> {$t('Zapri')}
              </button>
            </div>
          {:else}
          <!-- Ikonski gumbi ne smejo pod 44 px (pri 320 px jih je napis »Zapri« stisnil na 43):
               shrink-0, manjši razmik, ob premalo prostora gre »Zapri« v novo vrstico. -->
          <div class="flex flex-wrap items-center gap-1.5 mt-2.5">
            <button class="pressable w-11 h-11 rounded-full grid place-items-center shadow-card shrink-0"
                    style="background: var(--accent); color: #ffffff"
                    on:click={() => onPlanToStop(selectedStop!)}
                    aria-label={$t('Načrtuj pot do tega postajališča')}>
              <Navigation size={18} color="#ffffff" />
            </button>
            <button class="pressable w-11 h-11 rounded-full surface-2 grid place-items-center shrink-0"
                    on:click={() => stopTimetableOpen = true}
                    aria-label={$t('Vozni red postajališča')}>
              <CalendarClock size={18} />
            </button>
            <button class="pressable w-11 h-11 rounded-full surface-2 grid place-items-center shrink-0"
                    on:click={() => favStops.toggle(selectedStop!.id)}
                    aria-label={isFav ? $t('Odstrani iz priljubljenih') : $t('Dodaj med priljubljena')}>
              <Star size={18} fill={isFav ? 'var(--status-delay)' : 'none'} color={isFav ? 'var(--status-delay)' : 'var(--text-muted)'} />
            </button>
            <ReadAloud resetKey={selectedStop.id} text={stopText} />
            <button type="button" class="pressable mm-close ml-auto" on:click={() => onStopChange(null)}>
              <X size={16} strokeWidth={2.5} /> {$t('Zapri')}
            </button>
          </div>
          {/if}
        </div>

        <div class="mb-3"><Hint id="stop.fav" text={$t('Z zvezdico shraniš postajališče med priljubljene — njegovi odhodi so potem vedno na Domu.')} /></div>

        {#if nearBike}
          <!-- Zadnji kilometer: MBajk ob postajališču -->
          <button type="button"
                  class="pressable w-full flex items-center gap-3 rounded-2xl surface-2 px-3 py-2.5 mb-4 text-left"
                  on:click={() => { const b = nearBike; if (b) { selectBike(b); mapRef?.flyTo(b.lat, b.lon, 16); } }}>
            <span class="w-9 h-9 rounded-lg grid place-items-center shrink-0" style="background: #7C3AED; color: #ffffff"><Bike size={18} /></span>
            <span class="min-w-0 flex-1">
              <span class="block t-footnote text-muted">{$t('MBajk v bližini · {m} m', { m: Math.round(nearBike.m / 10) * 10 })}</span>
              <span class="block t-callout font-medium line-clamp-2">{nearBike.name}</span>
            </span>
            <span class="t-callout font-semibold shrink-0">{nearBike.bikes} <Bike size={14} class="inline -mt-0.5" /></span>
          </button>
        {/if}

        <div class="rounded-2xl p-4 flex items-center gap-3 mb-4"
             style="background: linear-gradient(135deg, var(--surface-2), var(--surface-3));">
          <div class="w-11 h-11 rounded-xl grid place-items-center" style="background: var(--accent); color: white;">
            <Clock size={20} />
          </div>
          <!-- aria-live: čas se osvežuje vsakih 15–30 s; bralnik zaslona sprememb prej ni javil. -->
          <div class="flex-1 min-w-0" aria-live="polite">
            <div class="t-footnote text-muted">{$t('Čakanje')}</div>
            <div class="t-headline font-semibold">
              {#if nextDayDep}
                {$t('Prvi {day} ob {time}', { day: fmtDayOffset(nextDayDep.dayOffset, nextDayDep.weekday), time: fmtTime(nextDayDep.depSec) })}
              {:else}
                {waitLabel(nextWait)}
              {/if}
            </div>
            {#if nextDayDep}
              <div class="t-footnote text-muted mt-0.5">{$t('Danes ni več odhodov · linija {line}', { line: nextDayDep.route.short })}</div>
            {/if}
          </div>
          {#if showLeaveHint && leaveInMin != null}
            {@const c = leaveInMin <= 0 ? 'var(--status-disrupt)' : leaveInMin <= 2 ? 'var(--status-delay)' : 'var(--status-ontime)'}
            <div class="text-right pl-3 border-l border-base shrink-0">
              <div class="t-footnote text-muted flex items-center gap-1 justify-end">
                <Footprints size={12} />
                {$t('Kreni')}
              </div>
              <div class="t-title3 font-bold leading-tight" style="color: {c}">
                {leaveInMin <= 0 ? (nextWait != null && nextWait <= 0 ? $t('zamuda') : $t('zdaj')) : `${leaveInMin} min`}
              </div>
              <div class="t-footnote text-muted">{$t('{n} min hoje', { n: walkToStopMin ?? '' })}</div>
            </div>
          {/if}
        </div>

        <div class="flex items-center justify-between mb-2">
          <h2 class="t-footnote text-muted uppercase tracking-wide">{$t('Naslednji odhodi')}</h2>
          <!-- »V živo« samo z vozilom: seznam ima lahko tudi odhod iz voznega reda (liveDepartures). -->
          <LiveDot live={liveArrivals.some(a => a.predicted)} label={liveArrivals.some(a => a.predicted) ? $t('V živo') : $t('Po voznem redu')} />
        </div>
        <span id="mm-na-karti" class="sr-only">{$t('Pokaži avtobus na karti')}</span>
        {#if liveArrivals.length > 0}
          <ul class="surface rounded-2xl border border-base overflow-hidden shadow-card">
            {#each liveArrivals.slice(0, 5) as a, i}
              {@const gtfsRoute = gtfs?.routes.find(r => r.short.toLowerCase() === a.lineCode.toLowerCase())}
              {@const cilj = rowTarget(gtfs, a.lineCode, a.headsign)}
              <li class="flex items-stretch {i > 0 ? 'border-t border-base' : ''}">
                <button class="pressable pl-4 pr-2 py-3 grid place-items-center" on:click={() => gtfsRoute && openLineTimetable(gtfsRoute, dirForArrival(a, gtfsRoute.id, selectedStop?.id ?? null), selectedStop?.id ?? null)} aria-label={$t('Vozni red linije {line}', { line: a.lineCode })}>
                  <LineBadge short={a.lineCode} routeId={gtfsRoute?.id ?? a.lineId} size="md" />
                </button>
                <button class="pressable flex-1 {$compactLists ? 'py-1.5' : 'py-3'} pr-4 pl-1 flex items-center gap-3 text-left min-w-0"
                        on:click={() => tapArrivalBus(a.busCode)}
                        aria-describedby="mm-na-karti">
                  <!-- Dostopno ime = vidna vsebina (linija, cilj, čas, zamuda); dejanje je opis (F10). -->
                  <span class="sr-only">{$t('Linija {line}', { line: a.lineCode })}</span>
                  <div class="flex-1 min-w-0">
                    <div class="{$compactLists ? 't-subhead' : 't-callout'} font-medium {simple ? '' : 'truncate'}">{cilj.dest}</div>
                    {#if cilj.via && !$compactLists}
                      <div class="t-footnote text-muted line-clamp-2">{$t('Vmes: {via}', { via: cilj.via })}</div>
                    {/if}
                    <!-- Ura je že v stolpcu časa (DepartureTime pri prikazu »ura« / »oboje»). -->
                    {#if a.busCode}
                      <div class="t-footnote text-muted mt-0.5">bus #{a.busCode}</div>
                    {/if}
                  </div>
                  <!-- Isti zapis časa in ista oznaka stanja kot na Domu: prej je tu pisalo
                       »77 min«, drugod »1 h 17«, oznaki pa sta bili 10 px. -->
                  <div class="flex flex-col items-end gap-0.5 shrink-0">
                    <DepartureTime minutesFromNow={etaRow(a, tick30)} depSec={liveDepSec(etaRow(a, tick30))} size={$compactLists ? 'sm' : 'md'} />
                    <DepartureStatus live={a.predicted} delayKnown={a.delayKnown} delayMin={a.delayMin} schedSec={schedOf(a.arrivalTime)} />
                  </div>
                </button>
                <!-- Zvonec samo v celotni aplikaciji: Preprost pogled ima svoj čarovnik v Mojih
                     opomnikih in pravilo »tarča ≥ 64 px z napisom«. Pri ozkem zaslonu z večjim
                     besedilom bi cilju ostalo ~65 px, zato ga tam skrije .mm-bell (app.css). -->
                {#if gtfsRoute && selectedStop && !simple}
                  {@const st = selectedStop}
                  <button class="mm-bell pressable w-11 shrink-0 grid place-items-center -ml-2" style="color: var(--text-muted)"
                          on:click={() => onRemind({ stopId: st.id, routeId: gtfsRoute.id, dir: dirForArrival(a, gtfsRoute.id, st.id), depSec: hmToSec(a.arrivalTime),
                                                     expectedAt: Date.now() + a.etaMin * 60_000, delayMin: a.delayKnown ? a.delayMin : null })}
                          aria-label={$t('Opomni me za {line} ob {time}', { line: a.lineCode, time: a.arrivalTime })}>
                    <AlarmClockPlus size={20} />
                  </button>
                {/if}
              </li>
            {/each}
          </ul>
        {:else if liveArrivalsLoading}
          <div class="surface-2 rounded-2xl p-4 t-callout text-muted">{$t('Nalagam žive prihode…')}</div>
        {:else if departures.length === 0}
          <div class="surface-2 rounded-2xl p-4 flex items-center gap-3">
            <MoonStar size={20} color="var(--text-muted)" />
            <div class="flex-1 min-w-0">
              <div class="t-callout text-muted">
                {gtfs && selectedStop && !departsFromStop(gtfs, selectedStop.id) ? $t('Končno postajališče: od tu avtobusi ne odpeljejo.') : $t('Danes ni več odhodov s tega postajališča.')}
              </div>
              {#if nextDayDep}
                <div class="t-footnote mt-0.5">
                  {$t('Prvi {day} ob', { day: fmtDayOffset(nextDayDep.dayOffset, nextDayDep.weekday) })}
                  <span class="font-semibold tabular-nums">{fmtTime(nextDayDep.depSec)}</span>
                  · {rowTarget(gtfs, nextDayDep.route.short, nextDayDep.trip.headsign).dest}
                </div>
              {/if}
            </div>
            {#if nextDayDep}
              <LineBadge short={nextDayDep.route.short} routeId={nextDayDep.route.id} size="sm" />
            {/if}
          </div>
        {:else}
          <ul class="surface rounded-2xl border border-base overflow-hidden shadow-card">
            {#each departures as d, i}
              {@const cilj = rowTarget(gtfs, d.route.short, d.trip.headsign)}
              <li class="px-4 {$compactLists ? 'py-1.5' : 'py-3'} flex items-center gap-3 {i > 0 ? 'border-t border-base' : ''}">
                <button class="pressable min-w-[44px] min-h-[44px] grid place-items-center -ml-1"
                        on:click={() => openLineTimetable(d.route, d.trip.dir, selectedStop?.id ?? null)}
                        aria-label={$t('Vozni red linije {line}', { line: d.route.short })}>
                  <LineBadge short={d.route.short} routeId={d.route.id} size={$compactLists ? 'sm' : 'md'} />
                </button>
                <div class="flex-1 min-w-0">
                  <div class="{$compactLists ? 't-subhead' : 't-callout'} font-medium {simple ? '' : 'truncate'}">{cilj.dest}</div>
                  {#if cilj.via && !$compactLists}
                    <div class="t-footnote text-muted line-clamp-2">{$t('Vmes: {via}', { via: cilj.via })}</div>
                  {/if}
                </div>
                <div class="flex flex-col items-end gap-0.5 shrink-0">
                  <DepartureTime minutesFromNow={d.minutesFromNow} depSec={d.depSec} size={$compactLists ? 'sm' : 'md'} />
                  <DepartureStatus live={false} />
                </div>
                {#if selectedStop && !simple}
                  {@const st = selectedStop}
                  <button class="mm-bell pressable min-w-[44px] min-h-[44px] -mr-3 -ml-1 grid place-items-center shrink-0" style="color: var(--text-muted)"
                          on:click={() => onRemind({ stopId: st.id, routeId: d.route.id, dir: d.trip.dir, depSec: d.depSec,
                                                     expectedAt: Date.now() + d.minutesFromNow * 60_000 })}
                          aria-label={$t('Opomni me za {line} ob {time}', { line: d.route.short, time: fmtTime(d.depSec) })}>
                    <AlarmClockPlus size={20} />
                  </button>
                {/if}
              </li>
            {/each}
          </ul>
        {/if}

        {#if liveArrivals.length > 0 || departures.length > 0}
          <button type="button"
                  class="pressable w-full h-11 mt-3 rounded-xl surface-2 border border-base flex items-center justify-center gap-2"
                  on:click={() => stopTimetableOpen = true}>
            <CalendarClock size={16} />
            <span class="t-callout font-medium">{$t('Celoten vozni red postajališča')}</span>
          </button>
        {/if}

        <IjppDepartures stop={selectedStop} />

      {:else if selectedVehicle}
        {#if stopBeforeVehicle}
          <button class="pressable w-full min-h-[48px] mb-3 px-3 py-2 rounded-xl surface-2 flex items-center gap-2.5 text-left"
                  on:click={backToStop}
                  aria-label={$t('Nazaj na postajališče {name}', { name: stopBeforeVehicle.name })}>
            <ArrowLeft size={18} color="var(--text-muted)" />
            <span class="min-w-0">
              <span class="block t-footnote text-muted">{$t('Nazaj na postajališče')}</span>
              <span class="block t-subhead font-semibold truncate">{stopBeforeVehicle.name}</span>
            </span>
          </button>
        {/if}
        {#if simple}
          <!-- Preprost pogled: smer v svoji vrstici (tri okrogle tipke so jo zožile na "Ja…"),
               gumbi z napisi pod njo. -->
          <div class="mb-3">
            <div class="flex items-center gap-3">
              <LineBadge short={selectedVehicle.routeShort} routeId={selectedVehicle.routeId} size="lg" />
              <div class="t-footnote text-muted uppercase tracking-wide">
                {$t('Avtobus')}{#if selectedLive}&nbsp;#{selectedLive.busCode}{/if}
              </div>
            </div>
            <div class="t-title2 font-semibold mt-2">→ {rowTarget(gtfs, selectedVehicle.routeShort, selectedVehicle.headsign).dest}</div>
            <div class="grid grid-cols-2 gap-2 mt-3">
              <ReadAloud variant="big" wide resetKey={selectedVehicle.tripId} text={vehicleText} />
              <button type="button" class="pressable mm-ms-act" class:mm-ms-act-accent={followBus}
                      on:click={() => followBus = !followBus}>
                <Navigation size={22} /> {followBus ? $t('Ne sledi več') : $t('Sledi avtobusu')}
              </button>
              <button type="button" class="pressable mm-ms-act col-span-2" on:click={closeVehicle}>
                <X size={22} strokeWidth={2.5} /> {$t('Zapri')}
              </button>
            </div>
          </div>
        {:else}
        <div class="flex items-start justify-between gap-3 mb-3">
          <div class="flex items-center gap-3 min-w-0">
            <LineBadge short={selectedVehicle.routeShort} routeId={selectedVehicle.routeId} size="lg" />
            <div class="min-w-0">
              <div class="t-footnote text-muted uppercase tracking-wide flex items-center gap-1.5">
                {$t('Avtobus')}
                {#if selectedLive}<span class="t-footnote" style="color: var(--text-muted)">#{selectedLive.busCode}</span>{/if}
              </div>
              <div class="t-title3 font-semibold truncate">→ {rowTarget(gtfs, selectedVehicle.routeShort, selectedVehicle.headsign).dest}</div>
            </div>
          </div>
          <div class="flex items-center gap-2">
            <ReadAloud tesno resetKey={selectedVehicle.tripId} text={vehicleText} />
            <button class="pressable w-11 h-11 rounded-full grid place-items-center shrink-0"
                    style="background: {followBus ? 'var(--accent)' : 'var(--surface-2)'}; color: {followBus ? 'white' : 'var(--text)'}"
                    on:click={() => followBus = !followBus}
                    aria-label={followBus ? $t('Prenehaj slediti') : $t('Sledim avtobus')}>
              <Navigation size={18} />
            </button>
            <button type="button" class="pressable mm-close" on:click={closeVehicle}>
              <X size={16} strokeWidth={2.5} /> {$t('Zapri')}
            </button>
          </div>
        </div>
        {/if}
        {#if selectedLive}
          {@const eta = vehicleArrival?.etaMin ?? null}
          {@const delay = vehicleArrival?.delayMin ?? null}
          <div class="rounded-2xl p-4 mb-4 flex items-center gap-3"
               style="background: linear-gradient(135deg, var(--surface-2), var(--surface-3));">
            <div class="w-11 h-11 rounded-xl grid place-items-center" style="background: {selectedLive.color}; color: white;">
              <Bus size={20} />
            </div>
            <div class="flex-1 min-w-0">
              <div class="t-footnote text-muted">{$t('Naslednje postajališče')}</div>
              {#if liveNextStopName}
                <div class="t-headline font-semibold {simple ? '' : 'truncate'}">{liveNextStopName}</div>
                <div class="t-subhead text-muted">
                  {#if eta == null}—{:else if eta === 0}{$t('prihaja zdaj')}{:else}{$t('čez {n} min', { n: eta })}{/if}
                </div>
              {:else}
                <div class="t-headline font-semibold">
                  {#if eta == null}—{:else if eta === 0}{$t('prihaja zdaj')}{:else}{$t('čez {n} min', { n: eta })}{/if}
                </div>
              {/if}
            </div>
            <!-- Prej »ocena« ravno takrat, ko je imel prihod dodeljeno vozilo (polje
                 predicted je od 0.19 pomenilo »vozilo dodeljeno«) — torej v živo. -->
            <!-- live po svežini vira (po 90 s je vozilo »Ocenjeno«), zamuda samo, če jo je
                 dal Marprom — ocenjena iz ure ima ±1 min šuma (realtime.ts). -->
            <DepartureStatus live={isLive} delayKnown={!!vehicleArrival?.delayKnown} delayMin={delay} schedSec={schedOf(vehicleArrival?.arrivalTime)} />
          </div>
        {/if}
        <div class="flex items-center justify-between mb-2">
          <h2 class="t-footnote text-muted uppercase tracking-wide">{$t('Naslednja postajališča')}</h2>
          <LiveDot live={isLive} label={isLive ? $t('V živo') : $t('Ocenjeno')} />
        </div>
        <ul class="surface rounded-2xl border border-base overflow-hidden shadow-card">
          {#each vehNextStops as ns, i}
            <li class="flex items-stretch {i > 0 ? 'border-t border-base' : ''}">
              <button class="pressable w-full px-4 py-2.5 flex items-center gap-3 text-left"
                      on:click={() => jumpToStopFromBus(ns.stop)}
                      aria-label={$t('Odpri postajališče {name}', { name: ns.stop.name })}>
                <div class="w-2.5 h-2.5 rounded-full shrink-0" style="background: {i === 0 ? selectedVehicle.color : 'var(--border-strong)'}"></div>
                <div class="flex-1 min-w-0 t-body {i === 0 ? 'font-semibold' : ''} {simple ? '' : 'truncate'}">{ns.stop.name}</div>
                <div class="t-footnote text-muted shrink-0">{fmtTime(ns.arr)} · {ns.minutes <= 0 ? $t('zdaj') : $t('čez {n} min', { n: ns.minutes })}</div>
              </button>
            </li>
          {/each}
        </ul>
        {#if selectedLive}
          <p class="mt-3 t-footnote text-muted px-1">{$t('Pozicija je GPS v živo; časi prihodov so iz voznega reda.')}</p>
        {:else}
          <p class="mt-3 t-footnote text-muted px-1">{$t('Pozicija je ocenjena iz voznega reda (±1–2 min).')}</p>
        {/if}

      {/if}
    </div>
  </BottomSheet>

  {#if stopSearchOpen}
    <div in:backdrop out:backdrop={{ out: true }} class="fixed inset-0 z-50 flex flex-col"
         style="background: rgba(0,0,0,0.45); backdrop-filter: blur(6px);"
         on:click|self={() => stopSearchOpen = false}
         role="presentation">
      <div in:sheet={{ from: 'top' }} out:sheet={{ out: true, from: 'top' }} class="surface w-full sm:max-w-lg mx-auto rounded-b-3xl shadow-float flex flex-col overflow-hidden"
           style="padding-top: env(safe-area-inset-top); max-height: calc(100dvh - 4rem);"
           role="dialog" aria-modal="true" aria-label={$t('Poišči postajališče')} tabindex="-1"
           use:focusTrap>
        <div class="flex items-center gap-2 px-4 pt-3 pb-3 shrink-0">
          <div class="relative flex-1 surface-2 rounded-xl border border-base">
            <Search size={18} color="var(--text-muted)" class="absolute left-3 top-1/2 -translate-y-1/2" />
            <!-- svelte-ignore a11y-autofocus -->
            <input bind:value={stopQuery}
                   autofocus
                   class="w-full h-12 bg-transparent rounded-[inherit] pl-10 pr-3 t-body"
                   placeholder={$t('Ime postajališča…')}
                   aria-label={$t('Ime postajališča')} />
          </div>
          <button class="pressable w-11 h-11 rounded-full surface-2 grid place-items-center shrink-0"
                  on:click={() => stopSearchOpen = false} aria-label={$t('Zapri')}>
            <X size={18} />
          </button>
        </div>
        <div class="flex-1 overflow-y-auto px-4 pb-4">
          {#if stopQuery.trim().length < 2}
            <div class="t-footnote text-muted text-center py-6">{$t('Vnesi vsaj dve črki imena postajališča.')}</div>
          {:else if stopSearchResults.length === 0}
            <div class="t-body text-muted text-center py-6">{$t('Ni zadetkov.')}</div>
          {:else}
            <ul class="surface-2 rounded-2xl overflow-hidden">
              {#each stopSearchResults as s, i}
                {@const hint = gtfs ? twinStopHint(gtfs, s) : ''}
                <li>
                  <button class="pressable w-full px-4 min-h-[52px] py-3 flex items-center gap-3 text-left {i > 0 ? 'border-t border-base' : ''}"
                          on:click={() => pickSearchedStop(s)}>
                    <MapPin size={18} color="var(--accent)" />
                    <div class="flex-1 min-w-0">
                      <div class="t-body font-medium truncate">{s.name}</div>
                      {#if hint}<div class="t-footnote text-muted line-clamp-2">{hint}</div>
                      {:else if s.code}<div class="t-footnote text-muted">{s.code}</div>{/if}
                    </div>
                  </button>
                </li>
              {/each}
            </ul>
          {/if}
        </div>
      </div>
    </div>
  {/if}

  {#if shareDialogOpen}
    <div in:backdrop out:backdrop={{ out: true }} class="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-4"
         style="background: rgba(0,0,0,0.45); backdrop-filter: blur(6px);"
         on:click|self={() => shareDialogOpen = false}
         role="presentation">
      <div in:sheet out:sheet={{ out: true }} class="surface w-full sm:max-w-md rounded-3xl shadow-float overflow-hidden flex flex-col"
           style="max-height: calc(100dvh - 2rem);"
           role="dialog" aria-modal="true" aria-label={$t('Deli pot')} tabindex="-1"
           use:focusTrap>
        <div class="flex items-center gap-3 px-5 pt-4 pb-2 shrink-0">
          <div class="min-w-0 flex-1">
            <div class="t-footnote text-muted uppercase tracking-wide">{$t('Deli pot')}</div>
            <div class="t-title3 font-semibold">{$t('Predogled')}</div>
          </div>
          <button class="pressable w-11 h-11 rounded-full surface-2 grid place-items-center"
                  on:click={() => shareDialogOpen = false} aria-label={$t('Zapri')}>
            <X size={18} />
          </button>
        </div>
        <div class="px-5 pb-4 space-y-3 overflow-y-auto">
          <div class="t-footnote text-muted">{$t('Informacije, ki jih deliš:')}</div>
          <pre class="surface-2 rounded-xl border border-base p-3 t-footnote whitespace-pre-wrap break-all">{shareText}</pre>
          <div class="flex gap-2">
            <button class="pressable flex-1 h-11 rounded-xl t-callout font-semibold"
                    style="background: var(--accent); color: #ffffff;"
                    on:click={() => copyShare('text')}>{$t('Kopiraj vse')}</button>
            <button class="pressable flex-1 h-11 rounded-xl surface-2 border border-base t-callout font-semibold"
                    on:click={() => copyShare('url')}>{$t('Samo povezavo')}</button>
          </div>
        </div>
      </div>
    </div>
  {/if}

  <StopTimetableModal open={stopTimetableOpen} {gtfs} stop={selectedStop}
    onClose={() => stopTimetableOpen = false}
    onOpenLine={(routeId, dir) => {
      const r = gtfs?.routes.find(x => x.id === routeId);
      if (!r) return;
      stopTimetableOpen = false;
      openLineTimetable(r, dir, selectedStop?.id ?? null);
    }} />
  <LineTimetableModal open={lineTimetableOpen} {gtfs} route={lineTimetableRoute} initialDir={lineTimetableDir}
    initialStopId={lineTimetableStopId}
    onClose={() => lineTimetableOpen = false}
    onOpenStop={(stopId) => {
      const s = gtfs?.stops.find(x => x.id === stopId);
      if (!s) return;
      lineTimetableOpen = false;
      selectedVehicle = null;
      selectedLive = null;
      followBus = false;
      onStopChange(s);
    }} />
</div>

<style>
  /* Preprost pogled: tarče ≥ 64 px, napis ob puščici (ikona sama ni razumljiva). */
  .mm-ms-back {
    display: inline-flex; align-items: center; gap: 10px;
    min-height: 64px; padding: 0 20px 0 14px; border-radius: 18px;
    background: var(--surface); border: 2px solid var(--border); color: var(--text);
    font-weight: 600; font-size: calc(16px * var(--ui-scale)); touch-action: manipulation;
  }
  /* Gumbi z napisi v listih postajališča in avtobusa v preprostem pogledu. */
  .mm-ms-act {
    display: inline-flex; align-items: center; justify-content: center; gap: 10px;
    width: 100%; min-height: 64px; padding: 8px 14px; border-radius: 18px; text-align: center;
    background: var(--surface-2); border: 2px solid var(--border); color: var(--text);
    font-weight: 600; font-size: calc(16px * var(--ui-scale)); line-height: 1.2; touch-action: manipulation;
  }
  .mm-ms-act-accent { background: var(--accent); border-color: var(--accent); color: #ffffff; }
  /* Zapri v listih postaje in avtobusa: napis z ikono X, ne sama X (Matej, 0.24.0).
     Od 0.26.0 v slogu ostalih gumbov lista — ploščata kapsula na --surface-2, visoka
     kot sosednji okrogli gumbi — namesto rdečega gumba z reliefom, ki je izstopal iz
     grafike aplikacije (Matej, 05.10.2026; evalvacija 04.10.2026, N14). */
  .mm-close {
    display: inline-flex; align-items: center; justify-content: center; gap: 6px;
    flex-shrink: 0; min-height: 44px; padding: 0 14px 0 10px; border-radius: 999px;
    background: var(--surface-2); color: var(--text); border: 1px solid var(--border);
    font-weight: 600; font-size: calc(15px * var(--ui-scale)); touch-action: manipulation;
  }
  .mm-close :global(svg) { flex-shrink: 0; }
  /* Ikona se ne krči, ko se napis prelomi v dve vrstici (sicer pade na ~14 px). */
  .mm-ms-act :global(svg) { flex-shrink: 0; }
  /* Okrogli gumbi karte (44 px) so v preprostem pogledu 64 px. */
  .mm-ms-simple :global(button.w-11.h-11) { width: 64px; height: 64px; }
  .mm-ms-zoom {
    width: 64px; height: 64px; border-radius: 18px;
    display: grid; place-items: center;
    background: var(--surface); border: 2px solid var(--border); color: var(--text);
    touch-action: manipulation;
  }
</style>
