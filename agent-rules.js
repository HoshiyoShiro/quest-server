// Quest rules for the agent API, copied from public/index.html (toggleDaily, toggleWeekly,
// toggleMonthly, toggleGoal, redeem, gainPoints, ...) so the agent can only produce states
// the web UI could produce too. If the rules in index.html change, change them here as well.
// The day/week/month rollover is NOT ported: actions are refused while the saved state is
// stale and the UI has to open the profile once to roll it over (see isStale).

const DAY_RESET_HOUR = 4; // quests roll over at 4am, same as the UI

function shiftedNow() { const d = new Date(); d.setHours(d.getHours() - DAY_RESET_HOUR); return d; }
function todayStr(d) {
  d = d || shiftedNow();
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}
function getWeekStart(d) {
  d = d || shiftedNow();
  const date = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const day = date.getDay();
  date.setDate(date.getDate() + (day === 0 ? -6 : 1 - day));
  return todayStr(date);
}
function getSeasonKey(d) {
  d = d || new Date();
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
}

// weekday scheduling: q.days = [0..6] (getDay values); empty/missing = active every day
function questActiveToday(q) {
  if (!q.days || q.days.length === 0) return true;
  return q.days.includes(new Date(todayStr() + 'T00:00:00').getDay());
}

function calcRank(lifetime) {
  let level = 1, remaining = lifetime, req = 100;
  while (remaining >= req) { remaining -= req; level++; req += 50; }
  return { level, current: remaining, req };
}

// True when the UI has not yet rolled the saved state over to the current day/week/month/season.
// Completing quests on such a state would be counted against the wrong period.
function isStale(s) {
  return !s.lastActiveDate || s.lastActiveDate < todayStr() ||
    !s.lastWeekStart || s.lastWeekStart < getWeekStart() ||
    !s.lastMonthKey || s.lastMonthKey < getSeasonKey() ||
    s.seasonKey !== getSeasonKey();
}

const NUM_DEFAULTS = { points: 0, lifetimePoints: 0, seasonXp: 0, completedCount: 0, redeemedCount: 0, bestStreak: 0,
  freezeTokens: 0, freezeEarnedTotal: 0, dailyActivityPoints: 0, weeklyActivityPoints: 0, monthlyActivityPoints: 0 };
function fillDefaults(s) {
  for (const k in NUM_DEFAULTS) if (typeof s[k] !== 'number') s[k] = NUM_DEFAULTS[k];
  if (!Array.isArray(s.history)) s.history = [];
  if (!s.dayLog || typeof s.dayLog !== 'object') s.dayLog = {};
}

function logDayDone(s, delta) {
  const t = todayStr();
  const entry = s.dayLog[t] || (s.dayLog[t] = { done: 0, missed: 0 });
  entry.done = Math.max(0, entry.done + delta);
}
function gainPoints(s, n) { s.points += n; s.lifetimePoints += n; s.seasonXp = Math.max(0, s.seasonXp + n); }
function losePoints(s, n) { s.points -= n; s.lifetimePoints -= n; s.seasonXp = Math.max(0, s.seasonXp - n); }

// Per-collection action config: which fields the UI toggles, and the activity bar it feeds.
const QUEST_RULES = {
  dailyQuests:   { done: 'completedToday',     streak: 'streak',      activity: 'dailyActivityPoints',   max: 100, daily: true },
  weeklyQuests:  { done: 'completedThisWeek',  streak: 'weekStreak',  activity: 'weeklyActivityPoints',  max: 300 },
  monthlyQuests: { done: 'completedThisMonth', streak: 'monthStreak', activity: 'monthlyActivityPoints', max: 500 }
};

// Each function returns { error: [code, message] } or { effects }.
function setQuestDone(s, key, q, wantDone) {
  const r = QUEST_RULES[key];
  if (r.daily && !questActiveToday(q)) return { error: ['not_active_today', 'This daily quest is not scheduled for today (rest day).'] };
  if (!!q[r.done] === wantDone) return { error: [wantDone ? 'already_complete' : 'not_complete', wantDone ? 'Quest is already complete for this period.' : 'Quest is not complete for this period.'] };
  const effects = { pointsDelta: 0, freezeTokenEarned: false };
  if (wantDone) {
    q[r.done] = true;
    q[r.streak] = (q[r.streak] || 0) + 1;
    q.doneCount = (q.doneCount || 0) + 1;
    logDayDone(s, 1);
    gainPoints(s, q.points);
    s.completedCount += 1;
    s[r.activity] = Math.min(r.max, s[r.activity] + q.points);
    effects.pointsDelta = q.points;
    if (r.daily) {
      if (q.streak > s.bestStreak) s.bestStreak = q.streak;
      if (q.streak > 0 && q.streak % 7 === 0) {
        s.freezeTokens += 1;
        s.freezeEarnedTotal += 1;
        s.history.push({ name: 'Earned a Streak Freeze token (from "' + q.name + '")', date: todayStr(), type: 'freeze' });
        effects.freezeTokenEarned = true;
      }
    }
  } else {
    q[r.done] = false;
    q[r.streak] = Math.max(0, (q[r.streak] || 0) - 1);
    q.doneCount = Math.max(0, (q.doneCount || 0) - 1);
    logDayDone(s, -1);
    losePoints(s, q.points);
    s.completedCount = Math.max(0, s.completedCount - 1);
    s[r.activity] = Math.max(0, s[r.activity] - q.points);
    effects.pointsDelta = -q.points;
  }
  return { effects };
}

function setGoalDone(s, g, wantDone) {
  if (!!g.completed === wantDone) return { error: [wantDone ? 'already_complete' : 'not_complete', wantDone ? 'Goal is already complete.' : 'Goal is not complete.'] };
  g.completed = wantDone;
  logDayDone(s, wantDone ? 1 : -1);
  if (wantDone) { gainPoints(s, g.points); s.completedCount += 1; } else { losePoints(s, g.points); s.completedCount = Math.max(0, s.completedCount - 1); }
  return { effects: { pointsDelta: wantDone ? g.points : -g.points, freezeTokenEarned: false } };
}

function redeemReward(s, r) {
  if (s.points < r.cost) return { error: ['insufficient_points', 'Not enough points: reward costs ' + r.cost + ', profile has ' + s.points + '.'] };
  s.points -= r.cost;
  s.redeemedCount += 1;
  s.history.push({ name: 'Redeemed: ' + r.name, date: todayStr(), type: 'redeem' });
  if (s.pinnedRewardId === r.id) s.pinnedRewardId = null;
  return { effects: { pointsDelta: -r.cost, freezeTokenEarned: false } };
}

// Read-only list of the UI's achievements (id, name, description). They unlock inside the
// web UI (checkAchievements runs after each UI action), so the agent only reads them.
const ACHIEVEMENTS = [
  ['first_blood', 'First Steps', 'Complete your first quest'], ['ten_down', 'Getting Started', 'Complete 10 quests'],
  ['century', 'Century Club', 'Complete 100 quests'], ['week_streak', 'Week Warrior', '7-day streak on a daily quest'],
  ['month_streak', 'Iron Will', '30-day streak on a daily quest'], ['first_redeem', 'Treat Yourself', 'Redeem your first reward'],
  ['big_spender', 'Big Spender', 'Redeem 5 rewards'], ['rank5', 'Rising Star', 'Reach Rank 5'],
  ['rank10', 'Veteran', 'Reach Rank 10'], ['shielded', 'Safety Net', 'Earn your first Streak Freeze token'],
  ['season_clear', 'Season Pass Holder', 'Claim every milestone in a season'], ['wordsmith', 'Wordsmith', 'Save 5 quotes to your inspiration board'],
  ['half_k', 'Unstoppable', 'Complete 500 quests'], ['login7', 'Regular', '7-day login streak'],
  ['login30', 'Devoted', '30-day login streak'], ['rank20', 'Ascended', 'Reach Rank 20'],
  ['freeze5', 'Iceberg', 'Earn 5 Streak Freeze tokens'], ['perfect_day', 'Perfect Day', 'Complete every daily quest (3+) in one day'],
  ['organizer', 'Organizer', 'Use 3 different quest categories'], ['whale', 'Whale', 'Redeem 20 rewards'],
  ['max_grinder', 'Max Grinder', 'Claim all daily activity milestones in one day'], ['week_grinder', 'Overachiever', 'Claim all weekly activity milestones in one week'],
  ['early_bird', 'Early Bird', 'Complete a daily quest before 8am'], ['night_owl', 'Night Owl', 'Grinding quests past midnight (12am-5am)']
].map(([id, name, description]) => ({ id, name, description }));

module.exports = { todayStr, getWeekStart, getSeasonKey, questActiveToday, calcRank, isStale, fillDefaults,
  setQuestDone, setGoalDone, redeemReward, ACHIEVEMENTS };
