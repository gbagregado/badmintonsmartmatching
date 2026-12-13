# Badminton Queue Manager — Improvement Roadmap

## Current Features

**Queue manager app** (`/`)
- Player registration with skill levels (A+ → G) and ELO ratings
- Smart matchmaking (balance, wait time, variety, streaks; adjustable challenge factor)
- Manual match builder with match-quality analysis and fairness log
- Multiple courts, singles & doubles, live court timers
- Score entry with badminton score sanity checks, auto re-queue and auto-assign
- Match history, win/loss stats, streaks
- Shuttle fees: per-match charges, payments, balances
- Supabase cloud sync (row-level writes + realtime), queue-master sign-in
- JSON export/import, demo data

**Player app** (`/player/`, installable PWA)
- Register from a phone (QR code); queue master approves
- Request to join / leave the queue
- "Request a set": invite 3 players, all accept, queue master approves
- "Prefer not to play with" list (flagged by the fairness checker)
- Personal stats, rating history, match history, shuttle balance

**Database**: `supabase/001_schema.sql` (tables) + `supabase/002_security.sql` (access rules)

**Tests**: `npm test` (matchmaker, fairness checker, storage)

### Next up
- Supabase anonymous sign-ins for the player app, so each phone has a real identity
  (today a device ID could be spoofed to act for another player)
- Show the same currency in both apps ($ in the queue manager, ₱ in the player app)

---

## Phase 2 — Short-term Improvements

### 🔄 Auto Re-queue Toggle
- After a match ends, automatically put players back in queue
- Add a per-player preference: "auto re-queue me after each game"

### ⏱ Rest Timer
- Enforce a minimum rest period between consecutive games for the same player
- Configurable rest time (e.g., 1 game gap minimum)

### 📊 Leaderboard View
- Sortable ranking table by rating, win rate, matches played
- Weekly/monthly reset option for seasonal leagues

### 🎯 Match Quality Score
- Show predicted match quality before assigning (closeness, variety score)
- Let the admin confirm or shuffle suggested pairings

### 👥 Partner Preferences
- Players can prefer/avoid specific partners in doubles
- "Lock team" option: keep two players always on the same team

---

## Phase 3 — Medium-term Enhancements

### 📱 PWA push notifications
- "Your match is ready on Court 3!"

### 🏆 Tournament Mode
- Round-robin or single-elimination bracket generator
- Group stages with automatic seeding based on ratings
- Print/export bracket

### 📈 Advanced Analytics
- Per-player performance graphs (rating over time)
- Head-to-head records
- Best/worst matchups
- Court utilization heat map (which courts are busiest)
- Average wait time tracking

---

## Phase 4 — Long-term Vision

### 🤖 ML-based Matchmaking
- Train a simple model on match outcomes to predict better pairings
- Factor in time-of-day performance, fatigue estimation, preferred partners

### 💰 Payment Integration
- Court booking fees / session passes
- Track who has paid for the session
- Stripe/PayPal integration

### 🏢 Multi-venue Support
- Manage multiple badminton halls from one dashboard
- Shared player profiles across venues

### 📅 Session Scheduling
- Calendar view for booking future sessions
- Recurring weekly games with pre-registered player lists
- Waitlist for full sessions

### 🎮 Gamification
- Achievement badges (10 wins, 5-game streak, play 50 matches)
- XP system alongside ELO
- Daily/weekly challenges ("Win a game against someone 100+ rating above you")

---

## Technical Improvements

| Area | Improvement |
|------|-------------|
| **Database** | Migrate from localStorage to IndexedDB for larger data, then optionally to Supabase/Firebase for cloud sync |
| **State Management** | Move to a reactive pattern (signals/observables) for smoother UI updates |
| **Testing** | Extend unit tests to the cloud layer and UI flows |
| **Accessibility** | ARIA labels, keyboard navigation, screen reader support |
| **i18n** | Multi-language support for different badminton communities |
| **Performance** | Virtual scrolling for large player lists, Web Workers for matchmaking computation |

---

## Quick Wins (can do today)
1. ✅ Add "Queue All" button
2. ✅ Match preview before assigning
3. ✅ Export/import data backup
4. Add sound notification when match is assigned
5. Add player search/filter on the Players tab
6. Show estimated wait time in queue
7. Add "Shuffle Queue" button for randomizing
