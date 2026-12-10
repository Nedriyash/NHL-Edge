import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUTPUT_PATH = path.resolve(__dirname, '..', 'data', 'live-slate.json');

const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
  Accept: 'application/json, text/plain, */*',
  'Accept-Language': 'en-US,en;q=0.9',
};

const ABBREV_MAP = { LA: 'LAK', NJ: 'NJD', SJ: 'SJS', TB: 'TBL', UTAH: 'UTA' };
const norm = (raw) => (raw ? ABBREV_MAP[String(raw).trim().toUpperCase()] || String(raw).trim().toUpperCase() : '');

function getEasternDateISO(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const m = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return `${m.year}-${m.month}-${m.day}`;
}

async function fetchJson(url, timeoutMs = 12000) {
  const res = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
  return res.json();
}

async function safeFetch(name, fn, fallback, status) {
  try {
    const data = await fn();
    status[name] = { ok: true };
    return data;
  } catch (err) {
    console.warn(`[NHL-Edge] ${name} failed: ${err.message}`);
    status[name] = { ok: false, error: err.message };
    return fallback;
  }
}

function parseEspnScoreboard(json) {
  const byMatchup = new Map();
  const fallbackGames = [];

  for (const event of json?.events ?? []) {
    const comp = event?.competitions?.[0];
    const home = comp?.competitors?.find((c) => c.homeAway === 'home');
    const away = comp?.competitors?.find((c) => c.homeAway === 'away');
    if (!home || !away) continue;

    const homeAbbrev = norm(home.team?.abbreviation);
    const awayAbbrev = norm(away.team?.abbreviation);
    const goalie = (c) => {
      const g = c?.probables?.find((p) => p.abbreviation === 'G') || c?.probables?.[0];
      return g?.athlete
        ? {
            id: g.athlete.id ?? null,
            name: g.athlete.fullName || g.athlete.displayName || null,
            status: g.status?.name || g.status?.type || 'Projected',
            record: g.statistics?.find((s) => s.name === 'record')?.displayValue ?? null,
          }
        : null;
    };

    const o = comp.odds?.[0];
    const odds = o
      ? {
          provider: o.provider?.name ?? 'Consensus',
          details: o.details ?? null,
          overUnder: o.overUnder ?? null,
          homeMoneyline: o.homeTeamOdds?.moneyLine ?? null,
          awayMoneyline: o.awayTeamOdds?.moneyLine ?? null,
          homeSpread: o.homeTeamOdds?.spreadOdds ?? null,
          awaySpread: o.awayTeamOdds?.spreadOdds ?? null,
        }
      : null;

    const extra = { espnEventId: event.id ?? null, starters: { away: goalie(away), home: goalie(home) }, odds };
    byMatchup.set(`${awayAbbrev}@${homeAbbrev}`, extra);

    fallbackGames.push({
      id: Number(event.id) || event.id,
      startTimeUTC: event.date ?? null,
      gameState: comp.status?.type?.state === 'in' ? 'LIVE' : comp.status?.type?.completed ? 'FINAL' : 'FUT',
      venue: comp.venue?.fullName ?? null,
      awayTeam: { abbrev: awayAbbrev, name: away.team?.displayName ?? awayAbbrev, score: Number(away.score ?? 0) },
      homeTeam: { abbrev: homeAbbrev, name: home.team?.displayName ?? homeAbbrev, score: Number(home.score ?? 0) },
      ...extra,
    });
  }
  return { byMatchup, fallbackGames };
}

function parseEspnInjuries(json) {
  const byTeam = {};
  for (const entry of json?.injuries ?? []) {
    const abbrev = norm(entry?.team?.abbreviation || entry?.abbreviation);
    if (!abbrev) continue;
    byTeam[abbrev] = (entry.injuries ?? []).map((inj) => ({
      player: inj.athlete?.displayName || inj.athlete?.fullName || 'Unknown',
      position: inj.athlete?.position?.abbreviation ?? null,
      status: inj.status ?? 'Questionable',
      detail: inj.shortComment || inj.longComment || inj.type?.description || null,
      updatedAt: inj.date ?? null,
    }));
  }
  return byTeam;
}

function parseStandings(json) {
  const byTeam = {};
  for (const r of json?.standings ?? []) {
    const abbrev = norm(r.teamAbbrev?.default || r.teamAbbrev);
    if (!abbrev) continue;
    byTeam[abbrev] = {
      points: r.points ?? 0,
      gamesPlayed: r.gamesPlayed ?? 0,
      wins: r.wins ?? 0,
      losses: r.losses ?? 0,
      otLosses: r.otLosses ?? 0,
      pointPctg: r.pointPctg ?? 0,
      goalDifferential: r.goalDifferential ?? 0,
      l10Record: `${r.l10Wins ?? 0}-${r.l10Losses ?? 0}-${r.l10OtLosses ?? 0}`,
      streak: `${r.streakCode ?? ''}${r.streakCount ?? ''}`,
    };
  }
  return byTeam;
}

async function fetchExternalOdds() {
  const key = process.env.ODDS_API_KEY;
  if (!key) return new Map();
  const data = await fetchJson(
    `https://api.the-odds-api.com/v4/sports/icehockey_nhl/odds/?apiKey=${encodeURIComponent(key)}&regions=us&markets=h2h,totals&oddsFormat=american`
  );
  const map = new Map();
  for (const g of data ?? []) {
    const book = g.bookmakers?.[0];
    if (!book) continue;
    const h2h = book.markets?.find((m) => m.key === 'h2h');
    const totals = book.markets?.find((m) => m.key === 'totals');
    map.set(`${g.away_team}::${g.home_team}`, {
      provider: book.title,
      overUnder: totals?.outcomes?.find((o) => o.name === 'Over')?.point ?? null,
      homeMoneyline: h2h?.outcomes?.find((o) => o.name === g.home_team)?.price ?? null,
      awayMoneyline: h2h?.outcomes?.find((o) => o.name === g.away_team)?.price ?? null,
    });
  }
  return map;
}

async function main() {
  const targetDate = getEasternDateISO();
  const sourceStatus = {};
  const previous = await readFile(OUTPUT_PATH, 'utf8').then(JSON.parse).catch(() => null);

  const [sched, scores, standings, espnSb, espnInj, extOdds] = await Promise.all([
    safeFetch('nhlSchedule', () => fetchJson(`https://api-web.nhle.com/v1/schedule/${targetDate}`), null, sourceStatus),
    safeFetch('nhlScores', () => fetchJson(`https://api-web.nhle.com/v1/score/${targetDate}`), null, sourceStatus),
    safeFetch('nhlStandings', () => fetchJson('https://api-web.nhle.com/v1/standings/now'), null, sourceStatus),
    safeFetch('espnScoreboard', () => fetchJson(`https://site.api.espn.com/apis/site/v2/sports/hockey/nhl/scoreboard?dates=${targetDate.replaceAll('-', '')}`), null, sourceStatus),
    safeFetch('espnInjuries', () => fetchJson('https://site.api.espn.com/apis/site/v2/sports/hockey/nhl/injuries'), null, sourceStatus),
    safeFetch('externalOdds', fetchExternalOdds, new Map(), sourceStatus),
  ]);

  const standingsByTeam = parseStandings(standings);
  const injuriesByTeam = parseEspnInjuries(espnInj);
  const { byMatchup, fallbackGames } = parseEspnScoreboard(espnSb);
  const scoreById = new Map((scores?.games ?? []).map((g) => [g.id, g]));
  const rawGames = (sched?.gameWeek?.find((d) => d.date === targetDate) ?? sched?.gameWeek?.[0])?.games ?? scores?.games ?? [];

  let games = rawGames.map((g) => {
    const live = scoreById.get(g.id) ?? g;
    const awayAbbrev = norm(live.awayTeam?.abbrev);
    const homeAbbrev = norm(live.homeTeam?.abbrev);
    const espn = byMatchup.get(`${awayAbbrev}@${homeAbbrev}`);
    const awayName = live.awayTeam?.placeName?.default ? `${live.awayTeam.placeName.default} ${live.awayTeam.commonName?.default ?? ''}`.trim() : awayAbbrev;
    const homeName = live.homeTeam?.placeName?.default ? `${live.homeTeam.placeName.default} ${live.homeTeam.commonName?.default ?? ''}`.trim() : homeAbbrev;

    return {
      id: live.id,
      season: live.season ?? null,
      gameType: live.gameType ?? 2,
      startTimeUTC: live.startTimeUTC ?? null,
      gameState: live.gameState ?? 'FUT',
      period: live.periodDescriptor?.number ?? null,
      clock: live.clock?.timeRemaining ?? null,
      venue: live.venue?.default ?? null,
      tvBroadcasts: (live.tvBroadcasts ?? []).map((b) => b.network).filter(Boolean),
      awayTeam: { id: live.awayTeam?.id ?? null, abbrev: awayAbbrev, name: awayName, logo: live.awayTeam?.logo ?? null, score: live.awayTeam?.score ?? 0, sog: live.awayTeam?.sog ?? null, standings: standingsByTeam[awayAbbrev] ?? null },
      homeTeam: { id: live.homeTeam?.id ?? null, abbrev: homeAbbrev, name: homeName, logo: live.homeTeam?.logo ?? null, score: live.homeTeam?.score ?? 0, sog: live.homeTeam?.sog ?? null, standings: standingsByTeam[homeAbbrev] ?? null },
      starters: espn?.starters ?? { away: null, home: null },
      odds: extOdds.get(`${awayName}::${homeName}`) ?? espn?.odds ?? null,
      injuries: { away: injuriesByTeam[awayAbbrev] ?? [], home: injuriesByTeam[homeAbbrev] ?? [] },
    };
  });

  if (games.length === 0 && fallbackGames.length > 0) {
    games = fallbackGames.map((g) => ({
      ...g,
      awayTeam: { ...g.awayTeam, standings: standingsByTeam[g.awayTeam.abbrev] ?? null },
      homeTeam: { ...g.homeTeam, standings: standingsByTeam[g.homeTeam.abbrev] ?? null },
      injuries: { away: injuriesByTeam[g.awayTeam.abbrev] ?? [], home: injuriesByTeam[g.homeTeam.abbrev] ?? [] },
    }));
  }

  if (games.length === 0 && previous?.date === targetDate && Array.isArray(previous.games)) {
    games = previous.games;
  }

  await mkdir(path.dirname(OUTPUT_PATH), { recursive: true });
  await writeFile(
    OUTPUT_PATH,
    `${JSON.stringify({ updatedAt: new Date().toISOString(), date: targetDate, gameCount: games.length, sourceStatus, games, standingsByTeam, injuriesByTeam }, null, 2)}\n`,
    'utf8'
  );
  console.log(`[NHL-Edge] Synced ${games.length} games for ${targetDate} -> ${OUTPUT_PATH}`);
}

main().catch((err) => {
  console.error('[NHL-Edge] Fatal sync error:', err);
  process.exit(1);
});
