// Renders the profile stat cards in metrics/ from live GitHub data.
//
//   GH_TOKEN=... node scripts/cards.mjs [--theme midnight|github|dracula]
//   node scripts/cards.mjs --sample data.json --theme midnight --out dir
//
// With a personal access token (scopes: repo, read:user) the totals include
// private repositories and private contributions. Only totals are drawn:
// no repository names appear in the cards.

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, all) => {
    if (a.startsWith("--")) acc.push([a.slice(2), all[i + 1] && !all[i + 1].startsWith("--") ? all[i + 1] : true]);
    return acc;
  }, [])
);

const THEME = args.theme || process.env.CARDS_THEME || "midnight";
const OUT = args.out || "metrics";
const IGNORED_LANGUAGES = new Set(["HTML", "CSS", "SCSS", "Less", "Dockerfile", "Makefile", "Procfile", "Jupyter Notebook", "MDX", "Batchfile"]);
const FONT = "'Segoe UI', -apple-system, BlinkMacSystemFont, Ubuntu, 'Helvetica Neue', Arial, sans-serif";

// ---------------------------------------------------------------- themes
const THEMES = {
  midnight: {
    single: {
      bg: ["#0b1020", "#131c3a"], border: "#24305a", text: "#e8ecf8", muted: "#8f9bc2",
      accent: ["#8b5cf6", "#22d3ee"], tile: "#ffffff", tileOpacity: 0.05, tileBorder: "#ffffff", tileBorderOpacity: 0.09,
      heat: ["#1a2344", "#2f3f8f", "#5865f2", "#8b5cf6", "#22d3ee"], glow: true,
    },
  },
  github: {
    dark: {
      bg: ["#0d1117", "#0d1117"], border: "#30363d", text: "#e6edf3", muted: "#8d96a0",
      accent: ["#2f81f7", "#a371f7"], tile: "#161b22", tileOpacity: 1, tileBorder: "#30363d", tileBorderOpacity: 1,
      heat: ["#161b22", "#0e4429", "#006d32", "#26a641", "#39d353"], glow: false,
    },
    light: {
      bg: ["#ffffff", "#ffffff"], border: "#d0d7de", text: "#1f2328", muted: "#59636e",
      accent: ["#0969da", "#8250df"], tile: "#f6f8fa", tileOpacity: 1, tileBorder: "#d0d7de", tileBorderOpacity: 1,
      heat: ["#ebedf0", "#9be9a8", "#40c463", "#30a14e", "#216e39"], glow: false,
    },
  },
  dracula: {
    single: {
      bg: ["#282a36", "#21222c"], border: "#44475a", text: "#f8f8f2", muted: "#a6accd",
      accent: ["#ff79c6", "#bd93f9"], tile: "#ffffff", tileOpacity: 0.04, tileBorder: "#44475a", tileBorderOpacity: 1,
      heat: ["#343746", "#4f4a7a", "#7c5fc0", "#bd93f9", "#ff79c6"], glow: true,
    },
  },
};

// ---------------------------------------------------------------- data
async function gql(query, variables) {
  const token = process.env.GH_TOKEN;
  if (!token) throw new Error("GH_TOKEN is not set");
  const res = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: { Authorization: `bearer ${token}`, "Content-Type": "application/json", "User-Agent": "profile-cards" },
    body: JSON.stringify({ query, variables }),
  });
  const json = await res.json();
  if (!res.ok || json.errors) throw new Error(`GraphQL error: ${JSON.stringify(json.errors || json)}`);
  return json.data;
}

async function fetchData() {
  const { viewer } = await gql(`{ viewer { login name createdAt
    repositoriesContributedTo(includeUserRepositories: true, contributionTypes: [COMMIT, PULL_REQUEST, REPOSITORY]) { totalCount } } }`);

  // Contributions, year by year since joining (a collection spans at most one year).
  const start = new Date(viewer.createdAt);
  const now = new Date();
  const totals = { contributions: 0, commits: 0, prs: 0, reviews: 0, issues: 0 };
  const days = [];
  for (let from = new Date(start); from < now; ) {
    const to = new Date(Math.min(now.getTime(), new Date(from).setFullYear(from.getFullYear() + 1) - 1000));
    const { viewer: v } = await gql(
      `query($from: DateTime!, $to: DateTime!) { viewer { contributionsCollection(from: $from, to: $to) {
        totalCommitContributions totalPullRequestContributions totalPullRequestReviewContributions
        totalIssueContributions restrictedContributionsCount
        contributionCalendar { totalContributions weeks { contributionDays { date contributionCount } } } } } }`,
      { from: from.toISOString(), to: to.toISOString() }
    );
    const c = v.contributionsCollection;
    totals.contributions += c.contributionCalendar.totalContributions;
    totals.commits += c.totalCommitContributions;
    totals.prs += c.totalPullRequestContributions;
    totals.reviews += c.totalPullRequestReviewContributions;
    totals.issues += c.totalIssueContributions;
    for (const w of c.contributionCalendar.weeks) for (const d of w.contributionDays) days.push({ date: d.date, count: d.contributionCount });
    from = new Date(to.getTime() + 1000);
  }
  const byDate = new Map(days.map((d) => [d.date, d.count]));
  const calendar = [...byDate.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([date, count]) => ({ date, count }));

  // Owned repositories, public and private, with language sizes.
  const repos = { total: 0, public: 0, private: 0, stars: 0 };
  const langs = new Map();
  let after = null;
  do {
    const { viewer: v } = await gql(
      `query($after: String) { viewer { repositories(ownerAffiliations: OWNER, first: 100, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes { isPrivate isFork stargazerCount
          languages(first: 20, orderBy: { field: SIZE, direction: DESC }) { edges { size node { name color } } } } } } }`,
      { after }
    );
    const page = v.repositories;
    for (const r of page.nodes) {
      if (r.isFork) continue;
      repos.total++;
      r.isPrivate ? repos.private++ : repos.public++;
      repos.stars += r.stargazerCount;
      for (const e of r.languages.edges) {
        if (IGNORED_LANGUAGES.has(e.node.name)) continue;
        const cur = langs.get(e.node.name) || { name: e.node.name, color: e.node.color || "#8b949e", size: 0 };
        cur.size += e.size;
        langs.set(e.node.name, cur);
      }
    }
    after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
  } while (after);

  return {
    name: process.env.CARDS_NAME || viewer.name || viewer.login,
    login: viewer.login,
    joinedYear: start.getFullYear(),
    contributedTo: viewer.repositoriesContributedTo.totalCount,
    totals,
    calendar,
    repos,
    languages: [...langs.values()].sort((a, b) => b.size - a.size),
    updatedAt: now.toISOString(),
  };
}

// ---------------------------------------------------------------- derived numbers
function streaks(calendar) {
  let longest = 0, run = 0;
  for (const d of calendar) { run = d.count > 0 ? run + 1 : 0; longest = Math.max(longest, run); }
  let i = calendar.length - 1;
  if (i >= 0 && calendar[i].count === 0) i--; // today may simply not have started yet
  let current = 0;
  for (; i >= 0 && calendar[i].count > 0; i--) current++;
  const best = calendar.reduce((m, d) => Math.max(m, d.count), 0);
  return { current, longest, best };
}

const fmt = (n) => n.toLocaleString("en-US");
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

// ---------------------------------------------------------------- shared svg parts
function frame(t, w, h, id, body) {
  const glow = t.glow
    ? `<circle cx="${w - 60}" cy="-20" r="140" fill="url(#${id}-glow)"/><circle cx="40" cy="${h + 30}" r="110" fill="url(#${id}-glow2)"/>`
    : "";
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" font-family="${FONT}">
  <defs>
    <linearGradient id="${id}-bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${t.bg[0]}"/><stop offset="1" stop-color="${t.bg[1]}"/></linearGradient>
    <linearGradient id="${id}-accent" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="${t.accent[0]}"/><stop offset="1" stop-color="${t.accent[1]}"/></linearGradient>
    <radialGradient id="${id}-glow"><stop offset="0" stop-color="${t.accent[0]}" stop-opacity="0.28"/><stop offset="1" stop-color="${t.accent[0]}" stop-opacity="0"/></radialGradient>
    <radialGradient id="${id}-glow2"><stop offset="0" stop-color="${t.accent[1]}" stop-opacity="0.18"/><stop offset="1" stop-color="${t.accent[1]}" stop-opacity="0"/></radialGradient>
    <clipPath id="${id}-clip"><rect width="${w}" height="${h}" rx="16"/></clipPath>
  </defs>
  <g clip-path="url(#${id}-clip)">
    <rect width="${w}" height="${h}" fill="url(#${id}-bg)"/>
    ${glow}
  </g>
  <rect x="0.5" y="0.5" width="${w - 1}" height="${h - 1}" rx="15.5" fill="none" stroke="${t.border}"/>
${body}
</svg>
`;
}

function cardTitle(t, x, y, text, right) {
  return `  <rect x="${x}" y="${y - 12}" width="4" height="16" rx="2" fill="url(#__ID__-accent)"/>
  <text x="${x + 14}" y="${y + 1}" fill="${t.text}" font-size="15" font-weight="600">${esc(text)}</text>
  ${right ? `<text x="${840 - x}" y="${y + 1}" fill="${t.muted}" font-size="12.5" text-anchor="end">${esc(right)}</text>` : ""}`;
}

// ---------------------------------------------------------------- cards
function overviewCard(t, d) {
  const W = 840, H = 236, id = "ov";
  const s = streaks(d.calendar);
  const tiles = [
    ["Contributions", fmt(d.totals.contributions), "all time"],
    ["Commits", fmt(d.totals.commits), "all time"],
    ["Pull requests", fmt(d.totals.prs), `${fmt(d.totals.reviews)} reviewed`],
    ["Repositories", fmt(d.repos.total), `${fmt(d.repos.private)} private`],
    ["Contributed to", fmt(d.contributedTo), "repositories"],
  ];
  const tw = 148, gap = 10, x0 = 28, ty = 84;
  const tileSvg = tiles.map(([label, value, sub], i) => {
    const x = x0 + i * (tw + gap);
    return `  <rect x="${x}" y="${ty}" width="${tw}" height="88" rx="12" fill="${t.tile}" fill-opacity="${t.tileOpacity}" stroke="${t.tileBorder}" stroke-opacity="${t.tileBorderOpacity}"/>
  <text x="${x + 16}" y="${ty + 26}" fill="${t.muted}" font-size="12.5">${esc(label)}</text>
  <text x="${x + 16}" y="${ty + 58}" fill="url(#ov-accent)" font-size="28" font-weight="700">${esc(value)}</text>
  <text x="${x + 16}" y="${ty + 77}" fill="${t.muted}" font-size="11.5">${esc(sub)}</text>`;
  }).join("\n");
  const facts = [
    `Current streak ${s.current} ${s.current === 1 ? "day" : "days"}`,
    `Longest streak ${s.longest} days`,
    `Best day ${fmt(s.best)} contributions`,
    `${fmt(d.calendar.slice(-365).reduce((a, x) => a + x.count, 0))} in the last year`,
  ];
  const factSvg = facts.map((f, i) => {
    const x = x0 + i * 198;
    return `  <circle cx="${x + 4}" cy="${ty + 116}" r="4" fill="${t.accent[i % 2]}"/>
  <text x="${x + 16}" y="${ty + 120}" fill="${t.text}" font-size="13">${esc(f)}</text>`;
  }).join("\n");
  const body = `  <text x="${x0}" y="44" fill="${t.text}" font-size="22" font-weight="700">${esc(d.name)}</text>
  <text x="${x0}" y="66" fill="${t.muted}" font-size="13">@${esc(d.login)} · on GitHub since ${d.joinedYear}</text>
  <rect x="${W - 196}" y="30" width="168" height="26" rx="13" fill="${t.tile}" fill-opacity="${t.tileOpacity}" stroke="${t.tileBorder}" stroke-opacity="${t.tileBorderOpacity}"/>
  <circle cx="${W - 180}" cy="43" r="4" fill="url(#ov-accent)"/>
  <text x="${W - 168}" y="47.5" fill="${t.muted}" font-size="12">Public + private repos</text>
${tileSvg}
${factSvg}`;
  return frame(t, W, H, id, body);
}

function activityCard(t, d) {
  const W = 840, id = "ac";
  const last = d.calendar.slice(-371);
  // Pad the front so the first column starts on Sunday.
  const first = new Date(last[0].date + "T00:00:00Z");
  const cells = [...Array(first.getUTCDay()).fill(null), ...last];
  const weeks = [];
  for (let i = 0; i < cells.length; i += 7) weeks.push(cells.slice(i, i + 7));
  const shown = weeks.slice(-53);
  const max = Math.max(1, ...last.map((x) => x.count));
  const sorted = last.map((x) => x.count).filter((c) => c > 0).sort((a, b) => a - b);
  const q = (p) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] : max;
  const cuts = [q(0.25), q(0.5), q(0.8)];
  const level = (c) => (c <= 0 ? 0 : c <= cuts[0] ? 1 : c <= cuts[1] ? 2 : c <= cuts[2] ? 3 : 4);
  const size = 11, gap = 3.5, x0 = 32, y0 = 68;
  const total = last.slice(-365).reduce((a, x) => a + x.count, 0);
  let rects = "", lastMonth = -1;
  const labels = [];
  shown.forEach((week, wi) => {
    week.forEach((day, di) => {
      if (!day) return;
      rects += `<rect x="${x0 + wi * (size + gap)}" y="${y0 + di * (size + gap)}" width="${size}" height="${size}" rx="2.5" fill="${t.heat[level(day.count)]}"/>`;
    });
    const firstDay = week.find(Boolean);
    if (firstDay) {
      const m = new Date(firstDay.date + "T00:00:00Z").getUTCMonth();
      if (m !== lastMonth && wi < shown.length - 2) {
        if (labels.length && wi - labels[labels.length - 1].wi < 3) labels.pop(); // no crowded labels
        labels.push({ wi, m });
        lastMonth = m;
      }
    }
  });
  const months = labels.map(({ wi, m }) =>
    `<text x="${x0 + wi * (size + gap)}" y="${y0 - 8}" fill="${t.muted}" font-size="11">${["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"][m]}</text>`).join("");
  const H = y0 + 7 * (size + gap) + 34;
  const legendX = W - 28 - 5 * (size + 4) - 64;
  const legend = `<text x="${legendX}" y="${H - 18}" fill="${t.muted}" font-size="11">Less</text>` +
    t.heat.map((c, i) => `<rect x="${legendX + 30 + i * (size + 4)}" y="${H - 27}" width="${size}" height="${size}" rx="2.5" fill="${c}"/>`).join("") +
    `<text x="${legendX + 34 + 5 * (size + 4)}" y="${H - 18}" fill="${t.muted}" font-size="11">More</text>`;
  const body = `${cardTitle(t, 28, 34, "Contributions in the last year", `${fmt(total)} contributions`)}
  ${months}
  ${rects}
  <text x="28" y="${H - 18}" fill="${t.muted}" font-size="11">Includes private contributions</text>
  ${legend}`;
  return frame(t, W, H, id, body.replaceAll("__ID__", id));
}

function languagesCard(t, d) {
  const W = 840, id = "lg";
  const total = d.languages.reduce((a, l) => a + l.size, 0) || 1;
  const top = d.languages.slice(0, 8).map((l) => ({ ...l, pct: (l.size / total) * 100 }));
  const rest = 100 - top.reduce((a, l) => a + l.pct, 0);
  if (rest >= 0.5) top.push({ name: "Other", color: t.muted, pct: rest });
  const x0 = 28, barW = W - 56, barY = 58;
  let x = x0, bar = "";
  for (const l of top) {
    const w = (l.pct / 100) * barW;
    bar += `<rect x="${x.toFixed(2)}" y="${barY}" width="${Math.max(w, 0).toFixed(2)}" height="12" fill="${l.color}"/>`;
    x += w;
  }
  const cols = 3, colW = barW / cols;
  const legend = top.map((l, i) => {
    const cx = x0 + (i % cols) * colW, cy = barY + 44 + Math.floor(i / cols) * 26;
    return `<circle cx="${cx + 6}" cy="${cy - 4}" r="5.5" fill="${l.color}"/>
  <text x="${cx + 20}" y="${cy}" fill="${t.text}" font-size="13.5">${esc(l.name)}</text>
  <text x="${cx + colW - 24}" y="${cy}" fill="${t.muted}" font-size="13" text-anchor="end">${l.pct.toFixed(1)}%</text>`;
  }).join("\n  ");
  const rows = Math.ceil(top.length / cols);
  const H = barY + 44 + rows * 26 + 8;
  const body = `${cardTitle(t, 28, 34, "Languages across all my repositories", `${fmt(d.repos.total)} repositories, public and private`)}
  <clipPath id="lg-bar"><rect x="${x0}" y="${barY}" width="${barW}" height="12" rx="6"/></clipPath>
  <g clip-path="url(#lg-bar)">${bar}</g>
  ${legend}`;
  return frame(t, W, H, id, body.replaceAll("__ID__", id));
}

// ---------------------------------------------------------------- main
const data = args.sample ? JSON.parse(await readFile(args.sample, "utf8")) : await fetchData();
const theme = THEMES[THEME];
if (!theme) throw new Error(`Unknown theme ${THEME}. Use one of: ${Object.keys(THEMES).join(", ")}`);
await mkdir(OUT, { recursive: true });
for (const mode of ["dark", "light"]) {
  const t = theme[mode] || theme.single;
  await writeFile(join(OUT, `overview-${mode}.svg`), overviewCard(t, data).replaceAll("__ID__", "ov"));
  await writeFile(join(OUT, `activity-${mode}.svg`), activityCard(t, data));
  await writeFile(join(OUT, `languages-${mode}.svg`), languagesCard(t, data));
}
console.log(`Rendered ${THEME} cards to ${OUT}/ (${data.repos.total} repositories, ${data.totals.contributions} contributions)`);
