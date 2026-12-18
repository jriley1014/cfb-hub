// CFB Hub data job. GitHub Actions runs it about every 5 minutes, and once a minute while games are on; it rewrites data/data.json.
//
// Sources (each on its own clock, so the CFBD free tier is never exceeded):
//   CollegeFootballData (key in the CFBD_API_KEY secret): games every 2 hours, rankings every 12,
//     lines every 8, teams and venues weekly.
//   ESPN's public scoreboard (no key): live scores, quarter and clock, every run while games are on.
//   Open-Meteo (no key): kickoff-hour forecasts every 6 hours.
// Playoff seeds are worked out from the latest CFP rankings and the conference champions.
//
// Run by hand:  CFBD_API_KEY=... node scripts/update.mjs [--full]
// --full refreshes every source now. FIXTURES=dir reads saved replies instead of the network (for tests).

import { readFile, writeFile, mkdir, rm } from "node:fs/promises";
import { existsSync } from "node:fs";

const ROOT = new URL("..", import.meta.url).pathname;
const DATA = ROOT + "data/";
const TZ = "America/New_York";
const FULL = process.argv.includes("--full") || process.env.FULL === "true";
const KEY = process.env.CFBD_API_KEY || "";
const FIX = process.env.FIXTURES || "";
const H = 36e5, DAY = 24 * H;
const EVERY = { games: 2 * H, ranks: 12 * H, lines: 8 * H, teams: 7 * DAY, venues: 7 * DAY, weather: 6 * H };
const BOOKS = ["DraftKings", "ESPN Bet", "Bovada", "consensus"];
const WMO = { 0: "Clear", 1: "Mostly clear", 2: "Partly cloudy", 3: "Cloudy", 45: "Fog", 48: "Fog", 51: "Drizzle", 53: "Drizzle", 55: "Drizzle", 56: "Freezing drizzle", 57: "Freezing drizzle", 61: "Light rain", 63: "Rain", 65: "Heavy rain", 66: "Freezing rain", 67: "Freezing rain", 71: "Light snow", 73: "Snow", 75: "Heavy snow", 77: "Snow", 80: "Showers", 81: "Showers", 82: "Heavy showers", 85: "Snow showers", 86: "Snow showers", 95: "Thunderstorms", 96: "Thunderstorms", 99: "Thunderstorms" };

const now = Date.now();
const readJSON = async (f, d) => { try { return JSON.parse(await readFile(f, "utf8")); } catch { return d; } };
const str = v => (v == null ? "" : String(v));
const bool = v => (v ? "TRUE" : "FALSE");
const pick = (o, ...k) => { for (const x of k) if (o && o[x] != null) return o[x]; return null; };
const hex = c => { const s = String(c || "").replace(/^#/, "").trim(); return /^[0-9a-f]{6}$/i.test(s) ? "#" + s.toLowerCase() : ""; };
const log = (...a) => console.log(...a);
// One row or record per line: git stores each change as a few changed lines, so the history stays small.
const rowsJSON = o => "{\n" + Object.entries(o).map(([k, v]) => JSON.stringify(k) + ":" + (Array.isArray(v) ? "[\n" + v.map(x => JSON.stringify(x)).join(",\n") + "\n]" : JSON.stringify(v))).join(",\n") + "\n}\n";

async function get(url, headers = {}) {
  if (FIX) {
    const name = url.replace(/^https:\/\//, "").replace(/[^a-z0-9]+/gi, "_").slice(0, 180) + ".json";
    const f = FIX + "/" + name;
    if (!existsSync(f)) throw new Error("no fixture " + name);
    return JSON.parse(await readFile(f, "utf8"));
  }
  for (let i = 0; i < 3; i++) {
    const r = await fetch(url, { headers: { Accept: "application/json", "User-Agent": "cfb-hub-data-job", ...headers } });
    if (r.ok) return r.json();
    if (r.status < 500 && r.status !== 429) throw new Error(`${r.status} from ${url.split("?")[0]}`);
    await new Promise(res => setTimeout(res, 2000 * (i + 1)));
  }
  throw new Error("gave up on " + url.split("?")[0]);
}
const cfbd = (path, q) => {
  if (!KEY && !FIX) throw new Error("CFBD_API_KEY is not set");
  return get("https://api.collegefootballdata.com" + path + "?" + new URLSearchParams(q), { Authorization: "Bearer " + KEY });
};

// Eastern wall-clock parts of a moment.
const et = (ms, o) => { const p = {}; for (const x of new Intl.DateTimeFormat("en-US", { timeZone: TZ, ...o }).formatToParts(new Date(ms))) p[x.type] = x.value; return p; };
const kickText = (iso, tbd) => {
  const t = Date.parse(iso); if (!t) return "";
  const p = et(t, { weekday: "short", month: "numeric", day: "numeric", hour: "numeric", minute: "2-digit", hour12: true });
  return `${p.weekday} ${p.month}/${p.day}` + (tbd ? "" : ` ${p.hour}:${p.minute} ${p.dayPeriod}`);
};
const ymdET = ms => { const p = et(ms, { year: "numeric", month: "2-digit", day: "2-digit" }); return p.year + p.month + p.day; };

async function main() {
  await mkdir(DATA, { recursive: true });
  const prev = await readJSON(DATA + "data.json", {});
  const state = await readJSON(DATA + "state.json", {});
  const raw = await readJSON(DATA + "raw.json", {});          // CFBD games as last fetched, with kickoff times
  const espn = await readJSON(DATA + "espn.json", {});        // latest ESPN state per game id
  const venues = await readJSON(DATA + "venues.json", {});
  const mo = +et(now, { month: "numeric" }).month, hr = +et(now, { hour: "numeric", hourCycle: "h23" }).hour;
  const season = +(process.env.SEASON || (await readJSON(DATA + "config.json", {})).season || (mo >= 7 ? new Date(now).getFullYear() : new Date(now).getFullYear() - 1));
  if (state.season !== season) { for (const k of Object.keys(EVERY)) delete state[k + "At"]; state.season = season; }
  const due = k => FULL || !prev.games || now - (state[k + "At"] || 0) >= EVERY[k];
  const inSeason = mo >= 8 || mo === 1;
  const kicks = (raw.games || []).map(g => ({ id: str(g.id), t: Date.parse(pick(g, "startDate", "start_date")) || 0, done: !!g.completed }));
  // Games on now: kicked off in the last 5 hours, or kicking off in the next 20 minutes, and not final.
  const liveWindow = kicks.some(k => !k.done && !(espn[k.id] && espn[k.id].done) && k.t && k.t - 20 * 6e4 <= now && now <= k.t + 5 * H);
  // Tells the workflow to keep looping once a minute while games are on.
  if (process.env.LIVE_FLAG) { if (liveWindow) await writeFile(process.env.LIVE_FLAG, "1"); else await rm(process.env.LIVE_FLAG, { force: true }); }
  if (!FULL && !inSeason && prev.games) { log("Off season: nothing to do."); return; }
  if (!FULL && prev.games && !liveWindow && (hr < 10 && hr >= 2)) { log("Overnight with no games on: nothing to do."); return; }
  let changed = false;

  // ---- Teams (weekly)
  let teams = prev.teams || [];
  if (due("teams")) {
    const rows = (await cfbd("/teams/fbs", { year: season })).map(t => [str(pick(t, "school")), str(pick(t, "abbreviation")), str(pick(t, "mascot")), str(pick(t, "conference")), hex(pick(t, "color")), hex(pick(t, "alternateColor", "alt_color")), str((pick(t, "logos") || [])[0])]).filter(r => r[0]);
    rows.sort((a, b) => a[3].localeCompare(b[3]) || a[0].localeCompare(b[0]));
    teams = rows; state.teamsAt = now; changed = true; log("teams", rows.length);
  }

  // ---- Games from CFBD (every 2 hours)
  if (due("games")) {
    // Only the fields the site and this job use are kept, so the saved copy stays small.
    raw.games = (await cfbd("/games", { year: season, seasonType: "both", classification: "fbs" })).map(g => ({
      id: pick(g, "id"), season: pick(g, "season"), week: pick(g, "week"), seasonType: pick(g, "seasonType", "season_type"), startDate: pick(g, "startDate", "start_date"),
      startTimeTBD: !!pick(g, "startTimeTBD", "start_time_tbd"), homeTeam: pick(g, "homeTeam", "home_team"), homeConference: pick(g, "homeConference", "home_conference"),
      homePoints: pick(g, "homePoints", "home_points"), awayTeam: pick(g, "awayTeam", "away_team"), awayConference: pick(g, "awayConference", "away_conference"),
      awayPoints: pick(g, "awayPoints", "away_points"), neutralSite: !!pick(g, "neutralSite", "neutral_site"), conferenceGame: !!pick(g, "conferenceGame", "conference_game"),
      completed: !!pick(g, "completed"), notes: pick(g, "notes"), venueId: pick(g, "venueId", "venue_id") }));
    state.gamesAt = now; changed = true; log("games", raw.games.length);
  }

  // ---- Playoff games whose teams are not set yet (CFBD lists a game only once both teams are known).
  // ESPN's scoreboard already has them, with TBD teams, so they come from there, day by day, every 2 hours.
  // Until the title game is on ESPN's schedule, look again every 15 minutes.
  const titleKnown = (raw.cfp || []).some(g => /national championship/i.test(g.notes));
  if ((mo === 12 || mo === 1) && (FULL || now - (state.cfpAt || 0) >= (titleKnown ? EVERY.games : 15 * 6e4))) {
    const start = Math.max(now, Date.UTC(season, 11, 14)), stop = Date.UTC(season + 1, 1, 1, 12), days = [];
    for (let t = start; t <= stop; t += DAY) days.push(ymdET(t));
    const found = [];
    for (let i = 0; i < days.length; i += 6) {
      await Promise.all(days.slice(i, i + 6).map(async d => {
        try {
          const j = await get(`https://site.api.espn.com/apis/site/v2/sports/football/college-football/scoreboard?dates=${d}&limit=100`);
          for (const e of j.events || []) {
            const c = (e.competitions || [])[0] || {}, note = str(((c.notes || [])[0] || {}).headline);
            if (!/college football playoff/i.test(note)) continue;
            const side = k => { const x = (c.competitors || []).find(y => y.homeAway === k); const t = (x && x.team) || {}; return +t.id > 0 ? str(t.location || t.displayName) : "TBD"; };
            found.push({ id: str(e.id), startDate: e.date, startTimeTBD: c.timeValid === false || /TBD/i.test(str(((e.status || {}).type || {}).shortDetail)), notes: note, homeTeam: side("home"), awayTeam: side("away") });
          }
        } catch (err) { log("ESPN playoff " + d + ": " + err.message); }
      }));
    }
    raw.cfp = found; state.cfpAt = now; changed = true; log("playoff games from ESPN", found.length);
  }

  // ---- Live overlay from ESPN while games are on (and once after the CFBD refresh to catch finals)
  if (FULL || liveWindow) {
    for (const d of new Set([ymdET(now - 6 * H), ymdET(now)])) {
      try {
        const j = await get(`https://site.api.espn.com/apis/site/v2/sports/football/college-football/scoreboard?dates=${d}&groups=80&limit=400`);
        for (const e of j.events || []) {
          const c = (e.competitions || [])[0] || {}, cs = c.competitors || [], st = (e.status || {}).type || {};
          const h = cs.find(x => x.homeAway === "home"), a = cs.find(x => x.homeAway === "away");
          if (!h || !a) continue;
          espn[str(e.id)] = { state: st.state || "pre", detail: st.state === "in" ? str(st.shortDetail) : "", done: !!st.completed, hs: h.score, as: a.score, at: now };
        }
        changed = true;
      } catch (err) { log("ESPN " + d + ": " + err.message); }
    }
    for (const [k, v] of Object.entries(espn)) if (now - v.at > 4 * DAY) delete espn[k];
  }

  const games = (raw.games || []).map(g => {
    const id = str(pick(g, "id")), start = pick(g, "startDate", "start_date");
    let hp = pick(g, "homePoints", "home_points"), ap = pick(g, "awayPoints", "away_points"), done = !!pick(g, "completed"), st = "", clock = "";
    const x = espn[id];
    if (x && !done) {
      if (x.state !== "pre" && x.hs != null && x.as != null) { hp = +x.hs; ap = +x.as; }
      if (x.done) done = true; else { st = x.state; clock = x.detail; }
    }
    return [id, str(pick(g, "season") || season), str(pick(g, "week")), str(pick(g, "seasonType", "season_type")), kickText(start, pick(g, "startTimeTBD", "start_time_tbd")),
      str(pick(g, "homeTeam", "home_team")), str(pick(g, "homeConference", "home_conference")), str(hp), str(pick(g, "awayTeam", "away_team")), str(pick(g, "awayConference", "away_conference")), str(ap),
      bool(pick(g, "neutralSite", "neutral_site")), bool(pick(g, "conferenceGame", "conference_game")), bool(done), str(pick(g, "notes")), st, clock, Date.parse(start) || 0];
  });
  // Playoff games ESPN has and CFBD does not yet, shown with TBD teams until CFBD lists them.
  const have = new Set(games.map(r => r[0]));
  for (const g of raw.cfp || []) {
    if (have.has(g.id)) continue;
    games.push([g.id, str(season), "1", "postseason", kickText(g.startDate, g.startTimeTBD), g.homeTeam, "", "", g.awayTeam, "", "", "TRUE", "FALSE", "FALSE", g.notes, "", "", Date.parse(g.startDate) || 0]);
  }
  games.sort((a, b) => (a[3] === "regular" ? 0 : 1) - (b[3] === "regular" ? 0 : 1) || +a[2] - +b[2] || a[17] - b[17]);
  games.forEach(r => r.pop());

  // ---- Rankings (every 12 hours)
  let ranks = prev.ranks || [];
  if (due("ranks")) {
    const rows = [];
    for (const type of ["regular", "postseason"]) {
      let weeks = [];
      try { weeks = await cfbd("/rankings", { year: season, seasonType: type }); } catch (err) { log("rankings " + type + ": " + err.message); continue; }
      for (const w of weeks) for (const p of pick(w, "polls") || []) for (const r of pick(p, "ranks") || [])
        rows.push([str(pick(w, "season") || season), str(pick(w, "seasonType", "season_type") || type), str(pick(w, "week")), str(pick(p, "poll")), str(pick(r, "rank")), str(pick(r, "school")), str(pick(r, "conference")), str(pick(r, "firstPlaceVotes", "first_place_votes") || 0), str(pick(r, "points") || 0)]);
    }
    if (rows.length) {
      rows.sort((a, b) => (a[1] === "regular" ? 0 : 1) - (b[1] === "regular" ? 0 : 1) || +a[2] - +b[2] || a[3].localeCompare(b[3]) || +a[4] - +b[4]);
      ranks = rows; changed = true; log("ranks", rows.length);
    }
    state.ranksAt = now;
  }

  // ---- Lines (every 8 hours)
  let lines = prev.lines || [];
  if (due("lines")) {
    const rows = [];
    for (const type of ["regular", "postseason"]) {
      let items = [];
      try { items = await cfbd("/lines", { year: season, seasonType: type }); } catch (err) { log("lines " + type + ": " + err.message); continue; }
      for (const g of items) {
        const ls = (pick(g, "lines") || []).filter(l => l && (l.spread != null || pick(l, "overUnder", "over_under") != null));
        if (!ls.length) continue;
        let best = null;
        for (const b of BOOKS) { best = ls.find(l => str(l.provider).toLowerCase() === b.toLowerCase()); if (best) break; }
        best = best || ls[0];
        rows.push([str(pick(g, "id")), str(best.provider), str(best.spread), str(pick(best, "formattedSpread", "formatted_spread")), str(pick(best, "overUnder", "over_under")), str(pick(best, "homeMoneyline", "home_moneyline")), str(pick(best, "awayMoneyline", "away_moneyline")), str(pick(best, "spreadOpen", "spread_open"))]);
      }
    }
    if (rows.length) { lines = rows; changed = true; log("lines", rows.length); }
    state.linesAt = now;
  }

  // ---- Weather (every 6 hours) for games in the next 16 days; past games keep their last forecast
  let weather = prev.weather || [];
  if (due("weather")) {
    if (due("venues") || !Object.keys(venues).length) {
      for (const v of await cfbd("/venues", {})) {
        const loc = v.location || {};
        let lat = v.latitude ?? loc.x, lon = v.longitude ?? loc.y;
        if (lat != null && Math.abs(lat) > 90) [lat, lon] = [lon, lat];
        if (v.id != null) venues[v.id] = { name: v.name || "", lat, lon, dome: !!v.dome };
      }
      state.venuesAt = now;
    }
    const keep = {}; for (const r of weather) keep[r[0]] = r;
    const need = [];
    for (const g of raw.games || []) {
      const t = Date.parse(pick(g, "startDate", "start_date")) || 0;
      if (pick(g, "completed") || !t || t < now - 6 * H || t > now + 17 * DAY) continue;
      const v = venues[pick(g, "venueId", "venue_id")]; if (!v) continue;
      const kick = new Date(t).toISOString().slice(0, 16).replace("T", " ");
      if (v.dome) { keep[str(g.id)] = [str(g.id), kick, v.name, "TRUE", "", "Indoors", "", ""]; continue; }
      if (v.lat == null || v.lon == null) continue;
      need.push({ id: str(g.id), kick, name: v.name, lat: +v.lat, lon: +v.lon });
    }
    const locs = [], idx = {}, key = n => n.lat.toFixed(3) + "," + n.lon.toFixed(3);
    for (const n of need) if (!(key(n) in idx)) { idx[key(n)] = locs.length; locs.push(n); }
    const fc = [];
    for (let i = 0; i < locs.length; i += 50) {
      const part = locs.slice(i, i + 50);
      try {
        let body = await get("https://api.open-meteo.com/v1/forecast?latitude=" + part.map(l => l.lat.toFixed(4)).join(",") + "&longitude=" + part.map(l => l.lon.toFixed(4)).join(",") +
          "&hourly=temperature_2m,precipitation_probability,weather_code,wind_speed_10m&temperature_unit=fahrenheit&wind_speed_unit=mph&timezone=GMT&forecast_days=16");
        if (!Array.isArray(body)) body = [body];
        part.forEach((_, j) => fc.push(body[j] || null));
      } catch (err) { log("weather: " + err.message); part.forEach(() => fc.push(null)); }
    }
    for (const n of need) {
      const f = fc[idx[key(n)]]; if (!f || !f.hourly) continue;
      const k = f.hourly.time.indexOf(n.kick.slice(0, 13).replace(" ", "T") + ":00"); if (k < 0) continue;
      const h = f.hourly, r = v => (v == null ? "" : str(Math.round(v)));
      keep[n.id] = [n.id, n.kick, n.name, "FALSE", r(h.temperature_2m[k]), WMO[h.weather_code[k]] || "", str(h.precipitation_probability[k] ?? ""), r(h.wind_speed_10m[k])];
    }
    weather = Object.values(keep).sort((a, b) => (a[1] < b[1] ? -1 : 1));
    state.weatherAt = now; changed = true; log("weather", weather.length);
  }

  if (!changed && prev.games) { log("No changes."); return; }

  const out = { asOf: new Date(now).toISOString(), season, teams, games, ranks, seeds: seeds(games, ranks, teams), lines, weather };
  const same = prev.games && JSON.stringify({ ...out, asOf: 0 }) === JSON.stringify({ ...prev, asOf: 0 });
  await writeFile(DATA + "state.json", JSON.stringify(state, null, 1));
  await writeFile(DATA + "raw.json", rowsJSON({ games: raw.games || [], cfp: raw.cfp || [] }));
  await writeFile(DATA + "espn.json", rowsJSON(espn).replace(/^\{\n/, "{\n"));
  await writeFile(DATA + "venues.json", JSON.stringify(venues));
  if (same) { log("Data unchanged."); return; }
  await writeFile(DATA + "data.json", rowsJSON(out));
  log("Wrote data.json:", games.length, "games,", games.filter(g => g[15] === "in").length, "live");
}

// 12-team playoff: the 5 highest-ranked conference champions and the 7 highest-ranked other teams,
// seeded in CFP ranking order. A champion is the conference title game winner, or until that game
// is played, the conference's highest-ranked team.
function seeds(games, ranks, teams) {
  const cfp = ranks.filter(r => /playoff/i.test(r[3]));
  if (!cfp.length) return [];
  const key = r => (r[1] === "regular" ? 0 : 1) * 100 + +r[2];
  const top = Math.max(...cfp.map(key));
  const list = cfp.filter(r => key(r) === top).sort((a, b) => +a[4] - +b[4]).map(r => ({ team: r[5], rank: +r[4], conf: r[6] }));
  const confOf = {}; for (const t of teams) confOf[t[0]] = t[3];
  for (const x of list) x.conf = confOf[x.team] || x.conf;
  const champ = {};
  for (const g of games) {
    if (g[3] !== "regular" || g[12] !== "FALSE" || !g[6] || g[6] !== g[9] || !/championship/i.test(g[14]) || g[13] !== "TRUE") continue;
    const hs = +g[7], as = +g[10]; if (hs === as) continue;
    champ[g[6]] = hs > as ? g[5] : g[8];
  }
  const confs = new Set(teams.map(t => t[3]).filter(c => c && !/independent/i.test(c)));
  for (const c of confs) if (!champ[c]) { const best = list.find(x => x.conf === c); if (best) champ[c] = best.team; }
  // A champion outside the CFP top 25 is placed by the latest AP, then Coaches poll, then fewest losses.
  const latest = re => { const ps = ranks.filter(r => re.test(r[3])); if (!ps.length) return {}; const k = Math.max(...ps.map(key)), o = {}; for (const r of ps) if (key(r) === k) o[r[5]] = +r[4]; return o; };
  const ap = latest(/^AP/i), coaches = latest(/coaches/i), losses = {};
  for (const g of games) if (g[13] === "TRUE" && g[7] !== "" && g[10] !== "") { const l = +g[7] < +g[10] ? g[5] : +g[10] < +g[7] ? g[8] : ""; if (l) losses[l] = (losses[l] || 0) + 1; }
  const order = team => { const c = list.find(x => x.team === team); return c ? c.rank : ap[team] ? 100 + ap[team] : coaches[team] ? 200 + coaches[team] : 300 + (losses[team] || 0); };
  const champs = Object.entries(champ).map(([conf, team]) => ({ team, conf, rank: order(team) })).sort((a, b) => a.rank - b.rank).slice(0, 5);
  const isChamp = new Set(champs.map(c => c.team));
  const field = [...champs];
  for (const x of list) { if (field.length >= 12) break; if (!isChamp.has(x.team) && field.filter(f => !isChamp.has(f.team)).length < 7) field.push(x); }
  field.sort((a, b) => a.rank - b.rank);
  return field.map((x, i) => [i + 1, x.team, isChamp.has(x.team) ? `Conference champion (${x.conf})` : "At-large"]);
}

main().catch(err => { console.error(err); process.exit(1); });
