# CFB Hub

Live college football scores, standings, rankings, bowls and the playoff bracket.

## How it works

- `index.html` is the whole site. It reads `data/data.json` every minute while it is open.
- `.github/workflows/scores.yml` runs `scripts/update.mjs` about every 5 minutes, and once a minute while games are on, committing `data/` when something changed. The site reads `data/data.json` straight from the repo. `.github/workflows/deploy.yml` republishes GitHub Pages when code or logos change.
- `scripts/update.mjs` decides what is due on each run:
  - CollegeFootballData: games every 2 hours, rankings every 12, odds every 8, teams and stadiums weekly (about 500 requests a month, inside the free tier).
  - ESPN's public scoreboard: live scores, quarter and clock on every run while games are on.
  - Open-Meteo: kickoff forecasts every 6 hours.
  - Playoff seeds: worked out from the latest CFP rankings and the conference champions.
- Outside the season (February to July) and overnight with no games on, runs exit without doing anything.

## Setup

1. Settings > Secrets and variables > Actions > New repository secret: `CFBD_API_KEY` (free key from collegefootballdata.com/key).
2. Settings > Pages > Build and deployment > Source: **GitHub Actions**.
3. Actions > Update and deploy > Run workflow, with "Refresh every source now" checked, for the first full load.
4. Custom domain: put the domain in a file named `CNAME` at the top of the repo, add the DNS records GitHub lists under Settings > Pages, then tick "Enforce HTTPS".

Next season: change `season` in `data/config.json`.
