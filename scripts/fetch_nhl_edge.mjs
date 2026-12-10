import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const OUTPUT_PATH = path.join(ROOT_DIR, 'data', 'live-slate.json');

const DEFAULT_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
  Accept: 'application/json, text/plain, */*',
  'Accept-Language': 'en-US,en;q=0.9',
  'Cache-Control': 'no-cache',
};

const TEAM_ABBREV_MAP = {
  LA: 'LAK',
  NJ: 'NJD',
  SJ: 'SJS',
  TB: 'TBL',
  UTAH: 'UTA',
};

function normalizeAbbrev(raw) {
  if (!raw) return '';
  const upper = String(raw).trim().toUpperCase();
  return TEAM_ABBREV_MAP[upper] || upper;
}

function getEasternDateISO(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);

  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return `${map.year}-${map.month}-${map.day}`;
}

async function fetchJson(url, options = {}) {
  const { timeoutMs = 12000, headers = {}, ...rest } = options;
  const res = await fetch(url, {
    ...rest,
    headers: { ...DEFAULT_HEADERS, ...headers },
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (!res.ok) {
    const snippet = await res.text().catch(() => '');
    throw new Error(
      `HTTP ${res.status} (${res.statusText}) from ${url}${snippet ? ` — ${snippet.slice(0, 120)}` : ''}`
    );
  }

  return res.json();
}

async function safeFetch(name, fn, fallback, statusTracker) {
  try {
    const data = await fn();
    statusTracker[name] = { ok: true };
    return data;
  } catch (err) {
    console.warn(`[NHL-Edge] Warning: ${name} feed failed (${err.message}). Using fallback.`);
    statusTracker[name] = { ok: false, error: err.message };
    return fallback;
  }
}

async function loadExistingSlate() {
  try {
    const raw = await readFile(OUTPUT_PATH, 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function parseEspnScoreboard(scoreboardJson) {
  const byMatchup = new Map();
  const fallbackGames = [];
  const events = scoreboardJson?.events ?? [];

  for (const event of events) {
    const comp = event?.competitions?.[0];
    if (!comp) continue;

    const homeComp = comp.competitors?.find((c) => c.homeAway === 'home');
    const awayComp = comp.competitors?.find((c) => c.homeAway === 'away');
    if (!homeComp || !awayComp) continue;

    const homeAbbrev = normalizeAbbrev(homeComp.team?.abbreviation);
    const awayAbbrev = normalizeAbbrev(awayComp.team?.abbreviation);
    const key = `${awayAbbrev}@${homeAbbrev}`;

    const extractGoalie = (competitor) => {
      const probables = competitor?.probables ?? [];
      const goalie =
        probables.find((p) => p.abbreviation === 'G' || p.name?.toLowerCase().includes('goalie')) ||
        probables[0];
      if (!goalie?.athlete) return null;
      return {
        id: goalie.athlete.id ?? null,
        name: goalie.athlete.fullName || goalie.athlete.displayName || null,
        status: goalie.status?.name || goalie.status?.type || 'Projected',
        record: goalie.statistics?.find((s) => s.name === 'record')?.displayValue ?? null,
      };
    };

    const primaryOdds = comp.odds?.[0] ?? null;
    const odds = primaryOdds
      ? {
          provider: primaryOdds.provider?.name ?? 'Consensus',
          details: primaryOdds.details ?? null,
          overUnder: primaryOdds.overUnder ?? null,
          homeMoneyline: primaryOdds.homeTeamOdds?.moneyLine ?? null,
          awayMoneyline: primaryOdds.awayTeamOdds?.moneyLine ?? null,
          homeSpread: primaryOdds.homeTeamOdds?.spreadOdds ?? null,
          awaySpread: primaryOdds.awayTeamOdds?.spreadOdds ?? null,
        }
      : null;

    const enriched = {
      espnEventId: event.id ?? null,
      starters: {
        away: extractGoalie(awayComp),
        home: extractGoalie(homeComp),
      },
      odds,
    };

    byMatchup.set(key, enriched);

    fallbackGames.push({
      id: Number(event.id) || event.id,
      startTimeUTC: event.date ?? null,
      gameState: comp.status?.type?.state === 'in' ? 'LIVE' : comp.status?.type?.completed ? 'FINAL' : 'FUT',
      venue: comp.venue?.fullName ?? null,
      awayTeam: {
        abbrev: awayAbbrev,
        name: awayComp.team?.displayName ?? awayAbbrev,
        score: Number(awayComp.score ?? 0),
        record: awayComp.records?.[0]?.summary ?? null,
      },
      homeTeam: {
        abbrev: homeAbbrev,
        name: homeComp.team?.displayName ?? homeAbbrev,
        score: Number(homeComp.score ?? 0),
        record: homeComp.records?.[0]?.summary ?? null,
      },
      ...enriched,
    });
  }

  return { byMatchup, fallbackGames };
}

function parseEspnInjuries(injuriesJson) {
  const byTeam = {};
  const teams = injuriesJson?.injuries ?? [];

  for (const entry of teams) {
    const abbrev = normalizeAbbrev(entry?.team?.abbreviation || entry?.abbreviation);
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

function parseStandings(standingsJson) {
  const byTeam = {};
  for (const row of standingsJson?.standings ?? []) {
    const abbrev = normalizeAbbrev(row.teamAbbrev?.default || row.teamAbbrev);
    if (!abbrev) continue;
    byTeam[abbrev] = {
      points: row.points ?? 0,
      gamesPlayed: row.gamesPlayed ?? 0,
      wins: row.wins ?? 0,
      losses: row.losses ?? 0,
      otLosses: row.otLosses ?? 0,
      pointPctg: row.pointPctg ?? 0,
      goalDifferential: row.goalDifferential ?? 0,
      l10Record: `${row.l10Wins ?? 0}-${row.l10Losses ?? 0}-${row.l10OtLosses ?? 0}`,
      streak: `${row.streakCode ?? ''}${row.streakCount ?? ''}`,
    };
  }
  return byTeam;
}

async function fetchOptionalExternalOdds() {
  const apiKey = process.env.ODDS_API_KEY;
  if (!apiKey) return new Map();

  const url = `https://api.the-odds-api.com/v4/sports/icehockey_nhl/odds/?apiKey=${encodeURIComponent(
    apiKey
  )}&regions=us&markets=h2h,totals&oddsFormat=american`;

  const data = await fetchJson(url);
  const byTeams = new Map();

  for (const game of data ?? []) {
    const book = game.bookmakers?.[0];
    if (!book) continue;
    const h2h = book.markets?.find((m) => m.key === 'h2h');
    const totals = book.markets?.find((m) => m.key === 'totals');

    const homeOutcome = h2h?.outcomes?.find((o) => o.name === game.home_team);
    const awayOutcome = h2h?.outcomes?.find((o) => o.name === game.away_team);
    const overOutcome = totals?.outcomes?.find((o) => o.name === 'Over');

    byTeams.set(`${game.away_team}::${game.home_team}`, {
      provider: book.title,
      overUnder: overOutcome?.point ?? null,
      homeMoneyline: homeOutcome?.price ?? null,
      awayMoneyline: awayOutcome?.price ?? null,
    });
  }

  return byTeams;
}

async function main() {
  const targetDate = getEasternDateISO();
  const statusTracker = {};
  const previousSlate = await loadExistingSlate();

  const [nhlSchedule, nhlScores, nhlStandings, espnScoreboard, espnInjuries, externalOdds] =
    await Promise.all([
      safeFetch(
        'nhlSchedule',
        () => fetchJson(`https://api-web.nhle.com/v1/schedule/${targetDate}`),
        null,
        statusTracker
      ),
      safeFetch(
        'nhlScores',
        () => fetchJson(`https://api-web.nhle.com/v1/score/${targetDate}`),
        null,
        statusTracker
      ),
      safeFetch(
        'nhlStandings',
        () => fetchJson('https://api-web.nhle.com/v1/standings/now'),
        null,
        statusTracker
      ),
      safeFetch(
        'espnScoreboard',
        () =>
          fetchJson(
            `https://site.api.espn.com/apis/site/v2/sports/hockey/nhl/scoreboard?dates=${targetDate.replaceAll(
              '-',
              ''
            )}`
          ),
        null,
        statusTracker
      ),
      safeFetch(
        'espnInjuries',
        () => fetchJson('https://site.api.espn.com/apis/site/v2/sports/hockey/nhl/injuries'),
        null,
        statusTracker
      ),
      safeFetch('externalOdds', fetchOptionalExternalOdds, new Map(), statusTracker),
    ]);

  const standingsByTeam = parseStandings(nhlStandings);
  const injuriesByTeam = parseEspnInjuries(espnInjuries);
  const { byMatchup: espnByMatchup, fallbackGames } = parseEspnScoreboard(espnScoreboard);

  const scoreGamesById = new Map((nhlScores?.games ?? []).map((g) => [g.id, g]));
  const scheduleDay =
    nhlSchedule?.gameWeek?.find((d) => d.date === targetDate) ?? nhlSchedule?.gameWeek?.[0];
  const rawNhlGames = scheduleDay?.games ?? nhlScores?.games ?? [];

  let games = rawNhlGames.map((game) => {
    const live = scoreGamesById.get(game.id) ?? game;
    const awayAbbrev = normalizeAbbrev(live.awayTeam?.abbrev);
    const homeAbbrev = normalizeAbbrev(live.homeTeam?.abbrev);
    const matchupKey = `${awayAbbrev}@${homeAbbrev}`;
    const espnData = espnByMatchup.get(matchupKey);

    const awayName =
      live.awayTeam?.placeName?.default && live.awayTeam?.commonName?.default
        ? `${live.awayTeam.placeName.default} ${live.awayTeam.commonName.default}`
        : live.awayTeam?.name?.default || awayAbbrev;

    const homeName =
      live.homeTeam?.placeName?.default && live.homeTeam?.commonName?.default
        ? `${live.homeTeam.placeName.default} ${live.homeTeam.commonName.default}`
        : live.homeTeam?.name?.default || homeAbbrev;

    const customOdds = externalOdds.get(`${awayName}::${homeName}`) ?? espnData?.odds ?? null;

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
      awayTeam: {
        id: live.awayTeam?.id ?? null,
        abbrev: awayAbbrev,
        name: awayName,
        logo: live.awayTeam?.logo ?? null,
        score: live.awayTeam?.score ?? 0,
        sog: live.awayTeam?.sog ?? null,
        standings: standingsByTeam[awayAbbrev] ?? null,
      },
      homeTeam: {
        id: live.homeTeam?.id ?? null,
        abbrev: homeAbbrev,
        name: homeName,
        logo: live.homeTeam?.logo ?? null,
        score: live.homeTeam?.score ?? 0,
        sog: live.homeTeam?.sog ?? null,
        standings: standingsByTeam[homeAbbrev] ?? null,
      },
      starters: espnData?.starters ?? { away: null, home: null },
      odds: customOdds,
      injuries: {
        away: injuriesByTeam[awayAbbrev] ?? [],
        home: injuriesByTeam[homeAbbrev] ?? [],
      },
    };
  });

  if (games.length === 0 && fallbackGames.length > 0) {
    games = fallbackGames.map((g) => ({
      ...g,
      awayTeam: { ...g.awayTeam, standings: standingsByTeam[g.awayTeam.abbrev] ?? null },
      homeTeam: { ...g.homeTeam, standings: standingsByTeam[g.homeTeam.abbrev] ?? null },
      injuries: {
        away: injuriesByTeam[g.awayTeam.abbrev] ?? [],
        home: injuriesByTeam[g.homeTeam.abbrev] ?? [],
      },
    }));
  }

  if (games.length === 0 && previousSlate?.date === targetDate && Array.isArray(previousSlate.games)) {
    console.warn('[NHL-Edge] All live schedule sources returned 0 games; preserving cached slate.');
    games = previousSlate.games;
  }

  const output = {
    updatedAt: new Date().toISOString(),
    date: targetDate,
    gameCount: games.length,
    sourceStatus: statusTracker,
    games,
    standingsByTeam,
    injuriesByTeam,
  };

  await mkdir(path.dirname(OUTPUT_PATH), { recursive: true });
  await writeFile(OUTPUT_PATH, `${JSON.stringify(output, null, 2)}\n`, 'utf8');
  console.log(`[NHL-Edge] Synced ${games.length} games for ${targetDate} -> ${OUTPUT_PATH}`);
}

main().catch((err) => {
  console.error('[NHL-Edge] Fatal sync error:', err);
  process.exit(1);
});
= externalOdds.get(`${awayName}::${homeName}`) ?? espnData?.odds ?? null;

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
      awayTeam: {
        id: live.awayTeam?.id ?? null,
        abbrev: awayAbbrev,
        name: awayName,
        logo: live.awayTeam?.logo ?? null,
        score: live.awayTeam?.score ?? 0,
        sog: live.awayTeam?.sog ?? null,
        standings: standingsByTeam[awayAbbrev] ?? null,
      },
      homeTeam: {
        id: live.homeTeam?.id ?? null,
        abbrev: homeAbbrev,
        name: homeName,
        logo: live.homeTeam?.logo ?? null,
        score: live.homeTeam?.score ?? 0,
        sog: live.homeTeam?.sog ?? null,
        standings: standingsByTeam[homeAbbrev] ?? null,
      },
      starters: espnData?.starters ?? { away: null, home: null },
      odds: customOdds,
      injuries: {
        away: injuriesByTeam[awayAbbrev] ?? [],
        home: injuriesByTeam[homeAbbrev] ?? [],
      },
    };
  });

  if (games.length === 0 && fallbackGames.length > 0) {
    games = fallbackGames.map((g) => ({
      ...g,
      awayTeam: { ...g.awayTeam, standings: standingsByTeam[g.awayTeam.abbrev] ?? null },
      homeTeam: { ...g.homeTeam, standings: standingsByTeam[g.homeTeam.abbrev] ?? null },
      injuries: {
        away: injuriesByTeam[g.awayTeam.abbrev] ?? [],
        home: injuriesByTeam[g.homeTeam.abbrev] ?? [],
      },
    }));
  }

  if (games.length === 0 && previousSlate?.date === targetDate && Array.isArray(previousSlate.games)) {
    console.warn('[NHL-Edge] All live schedule sources returned 0 games; preserving cached slate.');
    games = previousSlate.games;
  }

  const output = {
    updatedAt: new Date().toISOString(),
    date: targetDate,
    gameCount: games.length,
    sourceStatus: statusTracker,
    games,
    standingsByTeam,
    injuriesByTeam,
  };

  await writeFile(OUTPUT_PATH, `${JSON.stringify(output, null, 2)}\n`, 'utf8');
  console.log(`[NHL-Edge] Synced ${games.length} games for ${targetDate} -> ${OUTPUT_PATH}`);
}

main().catch((err) => {
  console.error('[NHL-Edge] Fatal sync error:', err);
  process.exit(1);
});
        
