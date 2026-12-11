import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUTPUT_PATH = path.resolve(__dirname, '..', 'data', 'live-slate.json');

const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
  Accept: 'application/json, text/plain, */*',
  'Accept-Language': 'en-US,en;q=0.9',
};

const TEAM_MAP = {
  TB: 'TBL', LA: 'LAK', SJ: 'SJS', NJ: 'NJD',
  UTAH: 'UTA', MON: 'MTL', WAS: 'WSH', VEG: 'VGK', CLB: 'CBJ', LV: 'VGK',
};

const STARTER_DB = {
  CAR: 'P. Kochetkov', NYI: 'I. Sorokin', LAK: 'D. Kuemper', SJS: 'Y. Askarov',
  FLA: 'J. Markstrom', TBL: 'A. Vasilevskiy', BOS: 'J. Swayman', TOR: 'A. Stolarz',
  EDM: 'D. Levi', VGK: 'A. Hill', COL: 'S. Wedgewood', DAL: 'J. Oettinger',
  WPG: 'S. Skinner', NYR: 'D. Garand', NJD: 'C. Hellebuyck', VAN: 'L. Merilainen',
  MIN: 'J. Wallstedt', OTT: 'L. Ullmark', MTL: 'J. Fowler', DET: 'D. Tarasov',
  BUF: 'U. Luukkonen', PIT: 'S. Murashov', PHI: 'J. Woll', WSH: 'L. Thompson',
  CBJ: 'C. Talbot', CHI: 'S. Knight', STL: 'J. Hofer', NSH: 'J. Saros',
  CGY: 'D. Cooley', ANA: 'L. Dostal', SEA: 'N. Kokko', UTA: 'K. Vejmelka',
};

function normTeam(abbr) {
  const up = String(abbr || '').toUpperCase().trim();
  return TEAM_MAP[up] || up;
}

function lastNameOf(fullName) {
  const parts = String(fullName || '').trim().split(/\s+/);
  return (parts[parts.length - 1] || '').toLowerCase().replace(/[^a-z]/g, '');
}

function sameGoalieName(a, b) {
  const la = lastNameOf(a);
  const lb = lastNameOf(b);
  return Boolean(la && lb && la === lb);
}

function toPhtDateStr(isoDate) {
  return new Date(new Date(isoDate).getTime() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

function toEtDateStr(isoDate) {
  return new Date(isoDate).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
}

function formatPhtTime(isoDate) {
  return new Date(isoDate).toLocaleTimeString('en-US', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
    timeZone: 'Asia/Manila',
  });
}

function getUsEasternRangeDates() {
  const now = Date.now();
  const list = [];
  for (let offsetDays = -12; offsetDays <= 2; offsetDays++) {
    list.push(
      new Date(now + offsetDays * 86400000)
        .toLocaleDateString('en-CA', { timeZone: 'America/New_York' })
        .replace(/-/g, '')
    );
  }
  return list;
}

async function fetchJson(url, timeoutMs = 10000) {
  const res = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error('HTTP ' + res.status + ' from ' + url);
  return res.json();
}

function collectEntries(node, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node.standings?.entries)) out.push(...node.standings.entries);
  if (Array.isArray(node.children)) node.children.forEach((c) => collectEntries(c, out));
  return out;
}

function extractStatusText(statusObj) {
  if (!statusObj) return '';
  if (typeof statusObj === 'string') return statusObj;
  return [
    statusObj.type?.name,
    statusObj.type?.description,
    statusObj.type?.abbreviation,
    typeof statusObj.type === 'string' ? statusObj.type : '',
    statusObj.name,
    statusObj.description,
    statusObj.abbreviation,
    statusObj.state,
  ]
    .filter(Boolean)
    .join(' ');
}

function parseEspnProbableGoalie(compObj) {
  const probs = Array.isArray(compObj?.probables) ? compObj.probables : [];
  const goalieProb = probs.find((p) => {
    const pos = String(p?.position?.abbreviation || p?.athlete?.position?.abbreviation || '').toUpperCase();
    return !pos || pos === 'G';
  });
  if (!goalieProb?.athlete) return null;

  const ath = goalieProb.athlete;
  const name = ath.shortName || ath.displayName || ath.fullName;
  if (!name) return null;

  const statusText = extractStatusText(goalieProb.status).toLowerCase();
  const isOfficiallyConfirmed =
    statusText.includes('confirm') ||
    statusText.includes('official') ||
    statusText.includes('verified') ||
    statusText.includes('starting') ||
    goalieProb.starter === true;

  let sv = null;
  const statsArr = Array.isArray(goalieProb.statistics)
    ? goalieProb.statistics
    : Array.isArray(ath.statistics)
      ? ath.statistics
      : [];
  for (const st of statsArr) {
    const stName = String(st?.name || st?.abbreviation || '').toLowerCase();
    if (stName.includes('savepct') || stName === 'sv%' || stName === 'savepercentage') {
      const parsed = parseFloat(st.displayValue ?? st.value);
      if (!isNaN(parsed)) {
        sv = parsed > 1 ? parsed / 1000 : parsed;
        break;
      }
    }
  }

  return {
    name,
    sv,
    confirmed: isOfficiallyConfirmed,
    source: isOfficiallyConfirmed ? 'ESPN-OFFICIAL' : 'UNVERIFIED-PROB',
  };
}

function parseSummaryStarters(summaryJson) {
  const found = {};

  for (const c of summaryJson?.header?.competitions?.[0]?.competitors || []) {
    const abbr = normTeam(c?.team?.abbreviation);
    const p = parseEspnProbableGoalie(c);
    if (abbr && p) found[abbr] = p;
  }

  for (const teamBlock of summaryJson?.rosters || []) {
    const abbr = normTeam(teamBlock?.team?.abbreviation);
    const starterGoalie = (teamBlock?.roster || []).find((r) => {
      const pos = String(r?.position?.abbreviation || r?.athlete?.position?.abbreviation || '').toUpperCase();
      return pos === 'G' && r?.starter === true;
    });
    if (abbr && starterGoalie?.athlete) {
      const name = starterGoalie.athlete.shortName || starterGoalie.athlete.displayName || starterGoalie.athlete.fullName;
      if (name) found[abbr] = { name, sv: found[abbr]?.sv ?? null, confirmed: true, source: 'ESPN-WARMUP' };
    }
  }

  for (const teamBox of summaryJson?.boxscore?.players || []) {
    const abbr = normTeam(teamBox?.team?.abbreviation);
    for (const grp of teamBox?.statistics || []) {
      const grpName = String(grp?.name || '').toLowerCase();
      const keys = Array.isArray(grp?.keys) ? grp.keys.join(',').toLowerCase() : '';
      if (grpName.includes('goal') || keys.includes('savepct') || keys.includes('saves')) {
        const starterEntry = (grp?.athletes || []).find((a) => a?.starter === true);
        if (abbr && starterEntry?.athlete) {
          const name = starterEntry.athlete.shortName || starterEntry.athlete.displayName || starterEntry.athlete.fullName;
          if (name) found[abbr] = { name, sv: found[abbr]?.sv ?? null, confirmed: true, source: 'ESPN-BOXSCORE' };
        }
      }
    }
  }

  return found;
}

function parseSummaryInjuries(summaryJson, gameObj) {
  const res = {
    away: { missingTop6: false, missingTopD: false, missingG1: false, outForwards: 0, outDefense: 0 },
    home: { missingTop6: false, missingTopD: false, missingG1: false, outForwards: 0, outDefense: 0 },
  };
  const baseHomeG = STARTER_DB[gameObj.homeAbbr] || '';
  const baseAwayG = STARTER_DB[gameObj.awayAbbr] || '';

  for (const block of summaryJson?.injuries || []) {
    const abbr = normTeam(block?.team?.abbreviation);
    const side = abbr === gameObj.homeAbbr ? 'home' : abbr === gameObj.awayAbbr ? 'away' : null;
    if (!side) continue;

    for (const item of block?.injuries || []) {
      const status = String(item?.status || '').toLowerCase();
      if (!status.includes('out') && !status.includes('ir') && !status.includes('injur') && !status.includes('scratch')) {
        continue;
      }
      const pos = String(item?.athlete?.position?.abbreviation || '').toUpperCase();
      const athName = item?.athlete?.displayName || item?.athlete?.shortName || '';

      if (pos === 'G') {
        const targetBase = side === 'home' ? baseHomeG : baseAwayG;
        if (sameGoalieName(athName, targetBase)) res[side].missingG1 = true;
      } else if (pos === 'D') {
        res[side].outDefense += 1;
        if (res[side].outDefense >= 2) res[side].missingTopD = true;
      } else if (['C', 'LW', 'RW', 'F'].includes(pos)) {
        res[side].outForwards += 1;
        if (res[side].outForwards >= 2) res[side].missingTop6 = true;
      }
    }
  }
  return res;
}

function computeHomeLossStreaks(games) {
  const streaks = {};
  const completed = games
    .filter((g) => g.state === 'post' && g.homeScore !== '' && g.awayScore !== '')
    .sort((a, b) => new Date(a.utcDate) - new Date(b.utcDate));

  for (const g of completed) {
    const hScore = Number(g.homeScore);
    const aScore = Number(g.awayScore);
    if (isNaN(hScore) || isNaN(aScore)) continue;
    if (hScore < aScore) {
      streaks[g.homeAbbr] = (streaks[g.homeAbbr] || 0) + 1;
    } else if (hScore > aScore) {
      streaks[g.homeAbbr] = 0;
    }
  }
  return streaks;
}

async function fetchFromOfficialNhlApi() {
  const [sched, st] = await Promise.all([
    fetchJson('https://api-web.nhle.com/v1/schedule/now', 10000),
    fetchJson('https://api-web.nhle.com/v1/standings/now', 10000).catch(() => null),
  ]);

  const teamStats = {};
  for (const row of st?.standings || []) {
    const abbr = normTeam(row?.teamAbbrev?.default);
    const gp = Math.max(1, Number(row?.gamesPlayed || 1));
    const gf = Number(row?.goalFor || 0);
    const ga = Number(row?.goalAgainst || 0);
    if (abbr && (gf > 0 || ga > 0)) {
      teamStats[abbr] = { gfg: (gf / gp).toFixed(2), gag: (ga / gp).toFixed(2) };
    }
  }

  const games = [];
  for (const day of sched?.gameWeek || []) {
    for (const g of day?.games || []) {
      if (!g?.id || !g?.startTimeUTC) continue;
      const awayAbbr = normTeam(g.awayTeam?.abbrev);
      const homeAbbr = normTeam(g.homeTeam?.abbrev);
      const awayPlace = g.awayTeam?.placeName?.default || awayAbbr;
      const awayCommon = g.awayTeam?.commonName?.default || '';
      const homePlace = g.homeTeam?.placeName?.default || homeAbbr;
      const homeCommon = g.homeTeam?.commonName?.default || '';
      const rawState = String(g.gameState || '').toUpperCase();
      const state = rawState === 'LIVE' || rawState === 'CRIT' ? 'in' : rawState === 'FINAL' || rawState === 'OFF' ? 'post' : 'pre';

      games.push({
        id: String(g.id),
        utcDate: g.startTimeUTC,
        etDate: toEtDateStr(g.startTimeUTC),
        phtDate: toPhtDateStr(g.startTimeUTC),
        phtTime: formatPhtTime(g.startTimeUTC),
        state,
        statusText: state === 'post' ? 'Final' : state === 'in' ? 'Live' : formatPhtTime(g.startTimeUTC),
        awayAbbr,
        awayName: (awayPlace + ' ' + awayCommon).trim(),
        awayScore: g.awayTeam?.score ?? '',
        awayRecord: '',
        homeAbbr,
        homeName: (homePlace + ' ' + homeCommon).trim(),
        homeScore: g.homeTeam?.score ?? '',
        homeRecord: '',
        oddsDetails: '',
        overUnder: null,
      });
    }
  }

  games.sort((a, b) => new Date(a.utcDate) - new Date(b.utcDate));

  const detectedGoalies = {};
  const boxResults = await Promise.allSettled(
    games.slice(0, 16).map((g) =>
      fetchJson('https://api-web.nhle.com/v1/gamecenter/' + encodeURIComponent(g.id) + '/boxscore', 8000).then((data) => ({
        game: g,
        data,
      }))
    )
  );

  for (const r of boxResults) {
    if (r.status !== 'fulfilled') continue;
    const { game, data } = r.value;
    const awayGoalies = data?.playerByGameStats?.awayTeam?.goalies || [];
    const homeGoalies = data?.playerByGameStats?.homeTeam?.goalies || [];
    const awayStarter = awayGoalies.find((x) => x?.starter === true);
    const homeStarter = homeGoalies.find((x) => x?.starter === true);
    if (awayStarter?.name?.default) {
      detectedGoalies[game.id + '_' + game.awayAbbr] = {
        name: awayStarter.name.default,
        sv: null,
        confirmed: true,
        source: 'NHL-OFFICIAL',
      };
    }
    if (homeStarter?.name?.default) {
      detectedGoalies[game.id + '_' + game.homeAbbr] = {
        name: homeStarter.name.default,
        sv: null,
        confirmed: true,
        source: 'NHL-OFFICIAL',
      };
    }
  }

  return { games, teamStats, detectedGoalies };
}

async function fetchLiveOddsMap(games) {
  const key = process.env.ODDS_API_KEY;
  if (!key) return {};
  try {
    const data = await fetchJson(
      'https://api.the-odds-api.com/v4/sports/icehockey_nhl/odds/?apiKey=' +
        encodeURIComponent(key) +
        '&regions=eu&markets=h2h,totals&oddsFormat=decimal',
      10000
    );
    if (!Array.isArray(data)) return {};
    const map = {};
    for (const ev of data) {
      const h2h = ev.bookmakers?.[0]?.markets?.find((m) => m.key === 'h2h')?.outcomes || [];
      const homeOut = h2h.find((o) => o.name === ev.home_team);
      const awayOut = h2h.find((o) => o.name === ev.away_team);
      if (!homeOut || !awayOut) continue;
      const g = games.find(
        (x) =>
          ev.home_team.includes(x.homeName.split(' ').pop()) &&
          ev.away_team.includes(x.awayName.split(' ').pop())
      );
      if (!g) continue;
      const pH = 1 / Number(homeOut.price);
      const pA = 1 / Number(awayOut.price);
      const fairH = pH / (pH + pA);
      const fairA = pA / (pH + pA);
      const estDraw = 0.22;
      map[g.awayAbbr + '_' + g.homeAbbr] = {
        dc1x: Number(Math.max(1.08, 1 / ((fairH * (1 - estDraw) + estDraw) * 1.045)).toFixed(2)),
        dcx2: Number(Math.max(1.10, 1 / ((fairA * (1 - estDraw) + estDraw) * 1.045)).toFixed(2)),
        w1: Number(Math.max(1.35, 1 / (fairH * (1 - estDraw) * 1.045)).toFixed(2)),
        w2: Number(Math.max(1.40, 1 / (fairA * (1 - estDraw) * 1.045)).toFixed(2)),
      };
    }
    return map;
  } catch (err) {
    console.warn('[NHL-Edge] Odds API skipped:', err.message);
    return {};
  }
}

async function main() {
  const dates = getUsEasternRangeDates();
  const [sbSettled, stData] = await Promise.all([
    Promise.allSettled(
      dates.map((d) => fetchJson('https://site.api.espn.com/apis/site/v2/sports/hockey/nhl/scoreboard?dates=' + d, 10000))
    ),
    fetchJson('https://site.web.api.espn.com/apis/v2/sports/hockey/nhl/standings?level=3', 10000)
      .catch(() => fetchJson('https://site.api.espn.com/apis/site/v2/sports/hockey/nhl/standings', 10000))
      .catch(() => null),
  ]);

  let teamStats = {};
  if (stData) {
    for (const entry of collectEntries(stData)) {
      const abbr = normTeam(entry.team?.abbreviation);
      const s = {};
      for (const item of entry.stats || []) s[item.name] = item.value;
      const gp = Math.max(1, Number(s.gamesPlayed || 1));
      const gf = Number(s.pointsFor || 0);
      const ga = Number(s.pointsAgainst || 0);
      if (gf > 0 || ga > 0) {
        teamStats[abbr] = { gfg: (gf / gp).toFixed(2), gag: (ga / gp).toFixed(2) };
      }
    }
  }

  const eventMap = new Map();
  for (const r of sbSettled) {
    if (r.status === 'fulfilled' && Array.isArray(r.value?.events)) {
      for (const ev of r.value.events) if (ev?.id) eventMap.set(ev.id, ev);
    }
  }

  if (eventMap.size === 0) {
    const defSb = await fetchJson('https://site.api.espn.com/apis/site/v2/sports/hockey/nhl/scoreboard', 10000).catch(() => null);
    for (const ev of defSb?.events || []) if (ev?.id) eventMap.set(ev.id, ev);
  }

  let detectedGoalies = {};
  let usedEspn = true;
  let games = Array.from(eventMap.values())
    .sort((a, b) => new Date(a.date) - new Date(b.date))
    .map((ev) => {
      const comp = ev.competitions?.[0] || {};
      const comps = comp.competitors || [];
      const home = comps.find((c) => c.homeAway === 'home') || comps[0] || {};
      const away = comps.find((c) => c.homeAway === 'away') || comps[1] || {};
      const homeAbbr = normTeam(home.team?.abbreviation);
      const awayAbbr = normTeam(away.team?.abbreviation);
      const odds = comp.odds?.[0] || null;

      const gameObj = {
        id: String(ev.id),
        utcDate: ev.date,
        etDate: toEtDateStr(ev.date),
        phtDate: toPhtDateStr(ev.date),
        phtTime: formatPhtTime(ev.date),
        state: comp.status?.type?.state || 'pre',
        statusText: comp.status?.type?.shortDetail || formatPhtTime(ev.date),
        awayAbbr,
        awayName: away.team?.displayName || awayAbbr,
        awayScore: away.score ?? '',
        awayRecord: away.records?.[0]?.summary || '',
        homeAbbr,
        homeName: home.team?.displayName || homeAbbr,
        homeScore: home.score ?? '',
        homeRecord: home.records?.[0]?.summary || '',
        oddsDetails: odds?.details || '',
        overUnder: odds?.overUnder || null,
      };

      const awayProb = parseEspnProbableGoalie(away);
      const homeProb = parseEspnProbableGoalie(home);
      if (awayProb) detectedGoalies[gameObj.id + '_' + awayAbbr] = awayProb;
      if (homeProb) detectedGoalies[gameObj.id + '_' + homeAbbr] = homeProb;

      return gameObj;
    });

  if (games.length === 0) {
    console.warn('[NHL-Edge] ESPN returned 0 events; falling back to api-web.nhle.com...');
    usedEspn = false;
    const nhlFallback = await fetchFromOfficialNhlApi();
    games = nhlFallback.games;
    teamStats = { ...teamStats, ...nhlFallback.teamStats };
    detectedGoalies = { ...detectedGoalies, ...nhlFallback.detectedGoalies };
  }

  if (games.length === 0) {
    throw new Error('Both ESPN and official NHL API returned 0 games');
  }

  const homeLossStreaks = computeHomeLossStreaks(games);
  const todayPht = toPhtDateStr(new Date().toISOString());
  const activeGames = games.filter((g) => g.phtDate >= todayPht);
  const autoInjuries = {};

  if (usedEspn) {
    const summaryResults = await Promise.allSettled(
      activeGames.map((g) =>
        fetchJson('https://site.api.espn.com/apis/site/v2/sports/hockey/nhl/summary?event=' + encodeURIComponent(g.id), 9000).then(
          (data) => ({ game: g, data })
        )
      )
    );

    for (const res of summaryResults) {
      if (res.status !== 'fulfilled') continue;
      const { game, data } = res.value;
      const starters = parseSummaryStarters(data);
      if (starters[game.awayAbbr]) detectedGoalies[game.id + '_' + game.awayAbbr] = starters[game.awayAbbr];
      if (starters[game.homeAbbr]) detectedGoalies[game.id + '_' + game.homeAbbr] = starters[game.homeAbbr];
      autoInjuries[game.id] = parseSummaryInjuries(data, game);
    }
  }

  const liveOddsMap = await fetchLiveOddsMap(games);
  const verifiedCount = Object.values(detectedGoalies).filter((g) => g.confirmed).length;

  await mkdir(path.dirname(OUTPUT_PATH), { recursive: true });
  await writeFile(
    OUTPUT_PATH,
    JSON.stringify(
      {
        updatedAt: new Date().toISOString(),
        feedSource: usedEspn ? 'ESPN' : 'NHL-API',
        gameCount: games.length,
        verifiedStarterCount: verifiedCount,
        games,
        teamStats,
        homeLossStreaks,
        detectedGoalies,
        autoInjuries,
        liveOddsMap,
      },
      null,
      2
    ) + '\n',
    'utf8'
  );

  console.log('[NHL-Edge] Synced ' + games.length + ' games via ' + (usedEspn ? 'ESPN' : 'NHL-API') + ' (' + verifiedCount + ' verified starters)');
}

main().catch((err) => {
  console.error('[NHL-Edge] Fatal sync error:', err);
  process.exit(1);
});
