// Zero-dependency Node 20 cloud scraper for NHL Edge (GitHub Actions)
// Fetches ESPN NHL Scoreboard + Standings + Official Game Summaries + Optional Odds API
// Writes validated snapshot to data/live-slate.json so the client app never hits mobile CORS/Load failed.

import fs from "node:fs";
import path from "node:path";

const TEAM_MAP = {
  TB: "TBL", LA: "LAK", SJ: "SJS", NJ: "NJD",
  UTAH: "UTA", MON: "MTL", WAS: "WSH", VEG: "VGK", CLB: "CBJ", LV: "VGK"
};

function normTeam(abbr) {
  const up = String(abbr || "").toUpperCase().trim();
  return TEAM_MAP[up] || up;
}

function lastNameOf(fullName) {
  const parts = String(fullName || "").trim().split(/\s+/);
  return (parts[parts.length - 1] || "").toLowerCase().replace(/[^a-z]/g, "");
}

function sameGoalieName(a, b) {
  const la = lastNameOf(a);
  const lb = lastNameOf(b);
  return Boolean(la && lb && la === lb);
}

function toPhtDateStr(isoDate) {
  const d = new Date(isoDate);
  const pht = new Date(d.getTime() + 8 * 3600 * 1000);
  return pht.toISOString().slice(0, 10);
}

function toEtDateStr(isoDate) {
  return new Date(isoDate).toLocaleDateString("en-CA", { timeZone: "America/New_York" });
}

function formatPhtTime(isoDate) {
  return new Date(isoDate).toLocaleTimeString("en-US", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
    timeZone: "Asia/Manila"
  });
}

function getUsEasternSingleDates() {
  const now = Date.now();
  return [-2, -1, 0, 1, 2].map(offsetDays => {
    const dt = new Date(now + offsetDays * 86400000);
    const ymd = dt.toLocaleDateString("en-CA", { timeZone: "America/New_York" });
    return ymd.replace(/-/g, "");
  });
}

async function fetchJson(url, ms = 10000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; NHLEdgeBot/4.2)",
        "Accept": "application/json"
      }
    });
    clearTimeout(timer);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } catch (err) {
    clearTimeout(timer);
    throw err;
  }
}

function collectEntries(node, out = []) {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node.standings?.entries)) out.push(...node.standings.entries);
  if (Array.isArray(node.children)) node.children.forEach(c => collectEntries(c, out));
  return out;
}

function parseEspnProbableGoalie(compObj) {
  const probs = Array.isArray(compObj?.probables) ? compObj.probables : [];
  const goalieProb = probs.find(p => {
    const pos = String(p?.position?.abbreviation || p?.athlete?.position?.abbreviation || "").toUpperCase();
    return !pos || pos === "G";
  });
  if (!goalieProb?.athlete) return null;

  const ath = goalieProb.athlete;
  const name = ath.shortName || ath.displayName || ath.fullName;
  if (!name) return null;

  const statusType = String(
    goalieProb.status?.type || goalieProb.status?.name || goalieProb.status?.description || goalieProb.status || ""
  ).toLowerCase();

  const isOfficiallyConfirmed =
    statusType.includes("confirm") ||
    statusType.includes("official") ||
    statusType.includes("verified") ||
    goalieProb.starter === true;

  let sv = null;
  const statsArr = Array.isArray(goalieProb.statistics)
    ? goalieProb.statistics
    : (Array.isArray(ath.statistics) ? ath.statistics : []);
  for (const st of statsArr) {
    const stName = String(st?.name || st?.abbreviation || "").toLowerCase();
    if (stName.includes("savepct") || stName === "sv%" || stName === "savepercentage") {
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
    source: isOfficiallyConfirmed ? "ESPN-OFFICIAL" : "UNVERIFIED-PROB"
  };
}

function parseSummaryStarters(summaryJson) {
  const found = {};

  const headerComps = summaryJson?.header?.competitions?.[0]?.competitors || [];
  for (const c of headerComps) {
    const abbr = normTeam(c?.team?.abbreviation);
    const p = parseEspnProbableGoalie(c);
    if (abbr && p) found[abbr] = p;
  }

  const rosters = Array.isArray(summaryJson?.rosters) ? summaryJson.rosters : [];
  for (const teamBlock of rosters) {
    const abbr = normTeam(teamBlock?.team?.abbreviation);
    const entries = Array.isArray(teamBlock?.roster) ? teamBlock.roster : [];
    const starterGoalie = entries.find(r => {
      const pos = String(r?.position?.abbreviation || r?.athlete?.position?.abbreviation || "").toUpperCase();
      return pos === "G" && r?.starter === true;
    });
    if (abbr && starterGoalie?.athlete) {
      const ath = starterGoalie.athlete;
      const name = ath.shortName || ath.displayName || ath.fullName;
      if (name) {
        found[abbr] = { name, sv: found[abbr]?.sv ?? null, confirmed: true, source: "ESPN-WARMUP" };
      }
    }
  }

  const boxPlayers = Array.isArray(summaryJson?.boxscore?.players) ? summaryJson.boxscore.players : [];
  for (const teamBox of boxPlayers) {
    const abbr = normTeam(teamBox?.team?.abbreviation);
    const statGroups = Array.isArray(teamBox?.statistics) ? teamBox.statistics : [];
    for (const grp of statGroups) {
      const grpName = String(grp?.name || "").toLowerCase();
      const keys = Array.isArray(grp?.keys) ? grp.keys.join(",").toLowerCase() : "";
      if (grpName.includes("goal") || keys.includes("savepct") || keys.includes("saves")) {
        const athletes = Array.isArray(grp?.athletes) ? grp.athletes : [];
        const starterEntry = athletes.find(a => a?.starter === true);
        if (abbr && starterEntry?.athlete) {
          const ath = starterEntry.athlete;
          const name = ath.shortName || ath.displayName || ath.fullName;
          if (name) {
            found[abbr] = { name, sv: found[abbr]?.sv ?? null, confirmed: true, source: "ESPN-BOXSCORE" };
          }
        }
      }
    }
  }

  return found;
}

function parseSummaryInjuries(summaryJson, gameObj, starterDb) {
  const injBlocks = Array.isArray(summaryJson?.injuries) ? summaryJson.injuries : [];
  const res = {
    away: { missingTop6: false, missingTopD: false, missingG1: false },
    home: { missingTop6: false, missingTopD: false, missingG1: false }
  };
  const baseHomeG = starterDb[gameObj.homeAbbr]?.name || "";
  const baseAwayG = starterDb[gameObj.awayAbbr]?.name || "";

  for (const block of injBlocks) {
    const abbr = normTeam(block?.team?.abbreviation);
    const side = abbr === gameObj.homeAbbr ? "home" : (abbr === gameObj.awayAbbr ? "away" : null);
    if (!side) continue;

    const items = Array.isArray(block?.injuries) ? block.injuries : [];
    for (const item of items) {
      const status = String(item?.status || "").toLowerCase();
      if (!status.includes("out") && !status.includes("ir") && !status.includes("injur") && !status.includes("scratch")) continue;
      const pos = String(item?.athlete?.position?.abbreviation || "").toUpperCase();
      const athName = item?.athlete?.displayName || item?.athlete?.shortName || "";

      if (pos === "G") {
        const targetBase = side === "home" ? baseHomeG : baseAwayG;
        if (sameGoalieName(athName, targetBase)) res[side].missingG1 = true;
      } else if (pos === "D") {
        res[side].missingTopD = true;
      } else if (pos === "C" || pos === "LW" || pos === "RW" || pos === "F") {
        res[side].missingTop6 = true;
      }
    }
  }
  return res;
}

async function main() {
  const configPath = path.resolve("data/rules-config.json");
  const config = fs.existsSync(configPath)
    ? JSON.parse(fs.readFileSync(configPath, "utf8"))
    : { baseTeamStats: {}, starterDb: {} };

  const starterDb = config.starterDb || {};
  const teamStats = { ...(config.baseTeamStats || {}) };

  const dates = getUsEasternSingleDates();
  const sbCalls = dates.map(d =>
    fetchJson(`https://site.api.espn.com/apis/site/v2/sports/hockey/nhl/scoreboard?dates=${d}`, 10000)
  );
  const stCall = fetchJson("https://site.web.api.espn.com/apis/v2/sports/hockey/nhl/standings?level=3", 10000)
    .catch(() => fetchJson("https://site.api.espn.com/apis/site/v2/sports/hockey/nhl/standings", 10000))
    .catch(() => null);

  const [sbSettled, stData] = await Promise.all([Promise.allSettled(sbCalls), stCall]);

  if (stData) {
    for (const entry of collectEntries(stData)) {
      const abbr = normTeam(entry.team?.abbreviation);
      const s = {};
      for (const item of (entry.stats || [])) s[item.name] = item.value;
      const gp = Math.max(1, Number(s.gamesPlayed || 1));
      const gf = Number(s.pointsFor || 0);
      const ga = Number(s.pointsAgainst || 0);
      if (gf > 0 || ga > 0) {
        teamStats[abbr] = {
          gfg: (gf / gp).toFixed(2),
          gag: (ga / gp).toFixed(2)
        };
      }
    }
  }

  const eventMap = new Map();
  for (const r of sbSettled) {
    if (r.status === "fulfilled" && Array.isArray(r.value?.events)) {
      for (const ev of r.value.events) if (ev?.id) eventMap.set(ev.id, ev);
    }
  }

  if (eventMap.size === 0) {
    const defSb = await fetchJson("https://site.api.espn.com/apis/site/v2/sports/hockey/nhl/scoreboard", 10000);
    for (const ev of (defSb?.events || [])) if (ev?.id) eventMap.set(ev.id, ev);
  }

  const verifiedStarters = {};
  const games = Array.from(eventMap.values())
    .sort((a, b) => new Date(a.date) - new Date(b.date))
    .map(ev => {
      const comp = ev.competitions?.[0] || {};
      const comps = comp.competitors || [];
      const home = comps.find(c => c.homeAway === "home") || comps[0] || {};
      const away = comps.find(c => c.homeAway === "away") || comps[1] || {};
      const homeAbbr = normTeam(home.team?.abbreviation);
      const awayAbbr = normTeam(away.team?.abbreviation);
      const odds = comp.odds?.[0] || null;

      const gameObj = {
        id: String(ev.id),
        utcDate: ev.date,
        etDate: toEtDateStr(ev.date),
        phtDate: toPhtDateStr(ev.date),
        phtTime: formatPhtTime(ev.date),
        state: comp.status?.type?.state || "pre",
        statusText: comp.status?.type?.shortDetail || formatPhtTime(ev.date),
        awayAbbr,
        awayName: away.team?.displayName || awayAbbr,
        awayScore: away.score ?? "",
        awayRecord: away.records?.[0]?.summary || "",
        homeAbbr,
        homeName: home.team?.displayName || homeAbbr,
        homeScore: home.score ?? "",
        homeRecord: home.records?.[0]?.summary || "",
        oddsDetails: odds?.details || "",
        overUnder: odds?.overUnder || null
      };

      const awayProb = parseEspnProbableGoalie(away);
      const homeProb = parseEspnProbableGoalie(home);
      if (awayProb) verifiedStarters[`${gameObj.id}_${awayAbbr}`] = awayProb;
      if (homeProb) verifiedStarters[`${gameObj.id}_${homeAbbr}`] = homeProb;

      return gameObj;
    });

  if (games.length === 0) {
    throw new Error("Aborting write: 0 NHL events returned from ESPN.");
  }

  // Probe official summaries for upcoming & live games
  const activeGames = games.filter(g => g.state !== "post");
  const autoInjuries = {};
  const summaryResults = await Promise.allSettled(
    activeGames.map(g =>
      fetchJson(`https://site.api.espn.com/apis/site/v2/sports/hockey/nhl/summary?event=${encodeURIComponent(g.id)}`, 9000)
        .then(data => ({ game: g, data }))
    )
  );

  for (const res of summaryResults) {
    if (res.status !== "fulfilled") continue;
    const { game, data } = res.value;
    const detected = parseSummaryStarters(data);
    for (const abbr of [game.awayAbbr, game.homeAbbr]) {
      if (!detected[abbr]) continue;
      const key = `${game.id}_${abbr}`;
      const existing = verifiedStarters[key];
      if (detected[abbr].confirmed || !existing?.confirmed) {
        verifiedStarters[key] = {
          name: detected[abbr].name,
          sv: detected[abbr].sv ?? existing?.sv ?? null,
          confirmed: Boolean(detected[abbr].confirmed),
          source: detected[abbr].source
        };
      }
    }
    autoInjuries[game.id] = parseSummaryInjuries(data, game, starterDb);
  }

  // Optional live odds via GitHub Secret ODDS_API_KEY
  const liveOddsMap = {};
  const oddsApiKey = (process.env.ODDS_API_KEY || "").trim();
  if (oddsApiKey) {
    try {
      const oddsData = await fetchJson(
        `https://api.the-odds-api.com/v4/sports/icehockey_nhl/odds/?apiKey=${encodeURIComponent(oddsApiKey)}&regions=eu&markets=h2h,totals&oddsFormat=decimal`,
        9000
      );
      if (Array.isArray(oddsData)) {
        for (const ev of oddsData) {
          const book = ev.bookmakers?.[0];
          const h2h = book?.markets?.find(m => m.key === "h2h")?.outcomes || [];
          if (h2h.length >= 2) {
            const homeOut = h2h.find(o => o.name === ev.home_team);
            const awayOut = h2h.find(o => o.name === ev.away_team);
            if (homeOut && awayOut) {
              const matchingGame = games.find(g =>
                ev.home_team.includes(g.homeName.split(" ").pop()) &&
                ev.away_team.includes(g.awayName.split(" ").pop())
              );
              if (matchingGame) {
                const pH = 1 / Number(homeOut.price);
                const pA = 1 / Number(awayOut.price);
                const overround = pH + pA;
                const fairH = pH / overround;
                const fairA = pA / overround;
                const estDraw = 0.22;
                const fair1X = fairH * (1 - estDraw) + estDraw;
                const fairX2 = fairA * (1 - estDraw) + estDraw;
                liveOddsMap[`${matchingGame.awayAbbr}_${matchingGame.homeAbbr}`] = {
                  dc1x: Number(Math.max(1.08, 1 / (fair1X * 1.045)).toFixed(2)),
                  dcx2: Number(Math.max(1.10, 1 / (fairX2 * 1.045)).toFixed(2)),
                  w1: Number(Math.max(1.35, 1 / (fairH * (1 - estDraw) * 1.045)).toFixed(2)),
                  w2: Number(Math.max(1.40, 1 / (fairA * (1 - estDraw) * 1.045)).toFixed(2))
                };
              }
            }
          }
        }
      }
    } catch (e) {
      console.warn("Odds API skipped:", e.message);
    }
  }

  const outPayload = {
    updatedAt: new Date().toISOString(),
    source: "github-actions-cloud",
    games,
    teamStats,
    verifiedStarters,
    autoInjuries,
    liveOddsMap
  };

  fs.mkdirSync(path.resolve("data"), exist_ok=True);
  fs.writeFileSync(path.resolve("data/live-slate.json"), JSON.stringify(outPayload, null, 2));
  console.log(`Wrote data/live-slate.json with ${games.length} games.`);
}

main().catch(err => {
  console.error("NHL Edge cloud sync failed:", err);
  process.exit(1);
});
