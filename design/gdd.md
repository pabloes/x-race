*Work in progress · grown from `gdd-template.md`*
*Draft from the repo and the S01 deck; §1–§3 written, §4–§9 drafted with open owner decisions; next, Pablo confirms the `[agent-decided]` lines.*

# ELON RACE

**Decentraland Creator Success Program**

| | |
|---|---|
| Public experience title | ELON RACE — IP & [Content Policy](https://decentraland.org/content/) status: owner declaration: `TBD:`; name screening: not searched; unresolved: the title uses a real person's first name, and the car model (credited CC-BY-4.0 "Tesla Roadster" by Y M C) and the key art show Tesla's Roadster design and badges |
| Deployment target | World `lowpol.dcl.eth` |
| Studio / team name | ZEROxWORK `[agent-decided]` (from `scene.json`) |
| Date | 2026-10-26 |
| Contact (Discord + email) | `TBD:` |

---

## 0. TL;DR

| | |
|---|---|
| **Player promise** | You are a roadster pilot. You race circuits the community builds, while thrusters and jumps send you upside down. |
| **Primary player** | For players who already enjoy arcade time-trial racers, arriving alone or with friends, looking for three-minute races they can improve every day. `[agent-decided]` |
| **Current status** | Playable core loop: two circuits (City, Skyline), solo races with up to 4 bots, one shared multiplayer race for up to 8, server-authoritative physics, keyboard and phone controls. Playable link: `TBD:` World link after the next deploy. |
| **Requested round** | V0 |
| **Live at end of the round** | A player can race City or Skyline solo or live, on desktop or phone, build a flat track in the minimal editor, and post a server-validated time on that day's ranked tracks. `[agent-decided]` |

---

## 1. Player Promise

**One-line promise.**

You are a roadster pilot. You race circuits the community builds, while thrusters and jumps send you upside down.

**One familiar comparison.**

An arcade time-trial racer, like Trackmania, but your car has thrusters and some straights are driven upside down.

**Why this game.**

We want a racing game the community both plays and builds: one player races the track another built, groups run tournaments, and everyone tries to beat their own time. That shared time and interaction is what we believe brings players back. The hype around the new Tesla Roadster can also draw curious players in.

---

## 2. First Minutes & How to Play

| Time | Player experience |
|---|---|
| **0–5 seconds after control** | You spawn by the grandstands while the camera flies over the circuit. A card offers SOLO or MULTIPLAYER, bots, a circuit vote and a big START button. |
| **5–10 seconds** | You press START. A 10-second countdown moves the camera behind your roadster on the grid. On GO you hold throttle and launch. |
| **10–60 seconds** | The HUD counts checkpoints (CP 1/12) and points to the next one. On the main straight a ramp throws you over two pillars; a charge pad fills your battery. Other drivers' cars and names share the grid. |
| **1–3 minutes** | You double-tap to boost, take the east ramp and drive upside down under a 32 m slab, then land on your wheels. Your first lap time appears. |
| **3–10 minutes** | After three laps the podium shows your position and time. Back in the lobby you vote the other circuit, add bots, or join the shared race. |
| **Natural stopping point** | The podium shows your best lap. `TBD:` the planned daily ranked board (Section 4) should show tomorrow's tracks here; today nothing persists in-game. |

**Player-facing How to Play.**

- Hold throttle, steer, hit every checkpoint
- Best time over three laps wins
- Live rivals share the same grid

---

## 3. Core Loop

| # | Step (verb) | What the player does (Player input → what they see or hear → what changes) | Why do it again? |
|---|---|----------------------------------------------------------------------------|---|
| 1 | Drive the line | Throttle, steer, brake or handbrake → the car drifts through the corner, tyres squeal → the next checkpoint counts | A cleaner line is a faster lap. |
| 2 | Charge | Cross a charge pad → the battery bar fills | Charge is what makes the next jump or boost possible. |
| 3 | Spend | Double-tap for boost or hold thrusters → speed, or a vertical lift that stretches or saves a jump | When and where to spend is the main decision of a lap. |
| 4 | Take the leap | Hit a ramp → fly, barrel roll (E), or drive the inverted ceiling → applause on a clean landing | The most memorable seconds of every lap. |
| 5 — optional | Beat the time | Cross the line → lap and race time, podium position | A known number to beat next race. |

| | |
|---|---|
| **One complete loop takes** | One lap is about one minute and ends at the line with a lap time; a race is three laps (about three minutes) ending on the podium. Earlier payoffs: every checkpoint, the jump in the first 20 seconds, the ceiling run. |
| **Decision, challenge, or expression** | Where to brake, whether to spend charge on boost or keep it to save a jump, when to use thrusters to cut over a gap, and how much air control to risk for a roll. |
| **Shortest satisfying visit / typical session** | 3 / 15 minutes `[agent-decided]`. One solo race against bots is about three minutes. |
| **Why repetition 10 remains appealing** | The track is known, so the challenge moves to tenths: better lines, earlier boosts, thruster shortcuts. Two circuits rotate by vote, and other live drivers or bots change every race. `TBD:` playtest whether this holds without a daily target. |

**Pillars.**

1. Build — players make the tracks other players race.
2. Play together — racing is a reason to meet strangers and bring friends, on the same grid or on each other's tracks.
3. Progress — you climb day by day, and a higher rank earns better rewards.

---

## 4. Why Players Come Back

### 4.1 The next-day (D1) sentence

> "A player who enjoyed their first session returns the next day (D1) because Hook 1, the daily energy for ranked races, refills at `TBD:` reset time, and climbing the ranking unlocks more and more exclusive rewards, which they know from the podium board showing their rank and the energy left."

### 4.2 The progression chain

> **Repeatable action → persistent reward → new capability, status, or social role → new decision or challenge**

| Moment | What persists or has been built? | What becomes possible next? | How can another player tell? |
|---|---|---|---|
| **End of first session** | Best lap per circuit and first ranked points (1–4 per daily track) | Improve today's times for the difference in points; tomorrow's tracks are visible | Your name and time on the daily board |
| **End of first week** | A higher rank, and the Club Circuit wearable each rank grants (`TBD:` points per rank) | Choose which daily tracks to grind for points; wear the reward | The wearable on your avatar in the lobby and grid |
| **Week 3+ — what takes more than two weeks?** | 315 points for the final wearable (12 a day at most, 42-day season) | First validated unlock at 315 wins the one Unique Winner Cap | The Winner Cap, one copy in the season |

`TBD:` end-of-first-week scene, after the unlock thresholds are set.

Currency or tradable rewards: wearables are earned only with server-validated ranked points and are supply-capped (Legendary 100, Exotic 50, Mythic 10, Unique 1 per design); the game never sells them, but a player can sell one they earned to another player. Main abuse risk: alternate accounts or bots farming points to resell wearables. `TBD:` anti-farming rule. Energy is a daily allowance for ranked races, not a currency; `TBD:` whether energy can ever be bought or earned.

### 4.3 Two return hooks

| Selected hook | Exact trigger or timing | What the player anticipates | Reminder channel + no-reminder fallback |
|---|---|---|---|
| **1.** Daily goals — daily energy for ranked races | Each player gets `TBD:` energy per day, refilled at `TBD:` reset time; 1 energy = 1 ranked race on the three daily tracks; friendly races are unlimited and free; best result on each track earns 1–4 points, improving earns only the difference | Today's races, a higher rank and the rarer rewards it unlocks | `TBD:` Community post; fallback: the lobby board shows today's tracks and points left |
| **2.** Season track — Club Circuit S01 | 42-day season; cumulative points, no demotion; 20 wearables | The next wearable and the 315-point Winner Cap race | `TBD:` Event listing at season start; fallback: points-to-next-wearable on the podium |

---

## 5. Social by Design

| | |
|---|---|
| **The repeatable social loop** | Player A climbs the ranking and earns a supply-capped wearable → Player B sees it on A's avatar in the lobby and on the grid, and races ranked to earn one too, or buys one from a player who sells it → both climb against each other on the same board → the rarer wearables show who climbed highest, a reason to race again. The game never sells wearables for money; the effort they cost is what gives them value. |
| **The disappearance test** | The live shared race breaks: no grid to share, nobody to pass. Solo races with bots, recorded benchmarks and the daily boards remain. |
| **From strangers to a group** | There is one shared multiplayer room, so every arrival who picks MULTIPLAYER is in the same lobby, sees the others' names and votes, and joins the same grid. No voice or text is needed. |
| **Recognition & continuity** | Names show in the lobby list, the race standings and the ranking. What persists is above all each player's rank, and every rank reached grants a wearable; the tracks the community builds, and the records and race times on them, persist too. A returning player sees who passed them and whose record to beat next. |
| **Quiet hours & player counts** | With nobody else online, a solo player races ranked until there are people for a live race: ranked races are against recorded runs of other players or bots of different difficulty (bots with different pace exist today; recorded runs are planned), so there is always someone to beat. Rank depends mainly on the track and the completion time: a lower time is a higher rank. Social play becomes viable at 2 players; the ideal group is 4 in these first versions; the target player count is 8 (the grid size). Tested count: 4 headless network clients (`npm run bot`), not human players. When a player is not racing, the main menu shows the live race and lets them join it from there (planned). |
| **Drop-in / drop-out** | A late arrival watches the running race as a spectator and joins the next grid. If a driver leaves, the race continues; a race ends 20 seconds after the winner finishes, or at 6 minutes at most. |
| **Visible play (the bystander test)** | You see a roadster fly off a ramp, roll, and drive along the underside of a slab. |
| **Shareable play (the memorable moment)** | Your car upside down under the ceiling slab at full speed, with another driver right behind you. |
| **Bring-a-friend** | When you organize a race or tournament, you want your friends in it: every participant who completes it earns you tournament-organizer points toward an organizer wearable. This comes in phase 4, after v1; the same model worked in our earlier game GolfCraft on SDK6. |

---

## 6. Mobile-First

**Every core-loop verb on touch.**

| Core-loop verb | How it works with touch controls |
|---|---|
| Drive the line | Explorer's jump button is the throttle; our left and right hold buttons steer; both together brake |
| Charge | Automatic: drive over the pad |
| Spend | Double-tap the jump button to boost; our LIFT button holds thrusters |
| Take the leap | Explorer's E button rolls in the air; F respawns at the last checkpoint |
| Beat the time | Phone lobby with full-width finger-sized rows; START is one tap |

**UI plan.**

The phone gets its own lobby and race card: full-width rows, large type, and a narrow race column at the top right that keeps clear of the explorer's joystick and buttons.

**Performance.**

Target: 60fps on recommended desktop hardware and 30fps on `TBD:` named phone in the mobile client, at 8 players. Server cost is measured (0.06 ms per car per tick); client fps is not profiled yet.

**Desktop-only dependencies.**

None known: the game uses WebSocket and standard input actions only. `TBD:` check against the Desktop vs Mobile Feature Gap tracker.

---

## 7. World, Look & Story

**Story / world.**

Roadsters with cold-gas thrusters race through a low-poly city built for stunts. `[agent-decided]`

**Visual direction.**

Low-poly retro: flat colours, white roadster in eight liveries, red-and-white kerbs and barriers, and a neon theme for Skyline. Signature shot: the car upside down under the ceiling slab, thrusters glowing. `TBD:` small-screen readability check of checkpoints and the next-checkpoint arrow.

---

## 8. Audience & Comparables

**Primary player + arrival context.**

> For players who already enjoy arcade time-trial racers, arriving alone or with friends, looking for three-minute races they can improve every day. `[agent-decided]`

**How the first group arrives.**

The first players come from four places: curiosity around Elon Musk's new Tesla Roadster, Decentraland players looking for a racing game, GolfCraft's players through the shared menu once GolfCraft is migrated to SDK7, and our own social networks. `TBD:` how these arrivals overlap in time to fill a live race of 4.

**Deliberately not for.**

Sim-racing fans looking for realistic handling. `[agent-decided]`

### Comparables

| | Comparable A — Decentraland: GolfCraft (our own earlier game) | Comparable B — outside Decentraland: Trackmania (played years ago; recent gameplay videos) |
|---|---|---|
| What we observed works | In our view the most complete Decentraland game, with the best retention and gameplay: multiplayer, tournaments, ranked play and seasons all in one game. | `TBD:` |
| What does not fit our audience or context—and why | Golf is turn-based and calm; ELON RACE is raced at the same time, in real time. | `TBD:` |
| What we will do differently | The same proven mechanics (ranked, tournaments, wearables), now for racing; built for mobile from the start; and the two games linked through the menu so players move from one to the other. | `TBD:` |

---

## 9. 4 Week Plan (v1 scope)

| Week | What is playable / done |
|---|---|
| 1 — Prototype definition | Current build live in `lowpol.dcl.eth`: City and Skyline, solo with bots, shared race, phone controls `[agent-decided]` |
| 2 — Core interaction + first-group test | Server-validated times on three daily ranked tracks and an in-world board; first group test at 4+ players `[agent-decided]` |
| 3 — Core systems refinement | Season points and wearable unlock thresholds; podium shows points and tomorrow's tracks `[agent-decided]` |
| 4 — Playable release, including testing and deployment | Mobile playtest, fixes, deploy `[agent-decided]` |

`[OPEN: re-plan the four weeks now that the minimal editor is in v1 alongside the daily ranked tracks]`

**What keeps the experience changing after launch.**

- Without building a new level, variation comes from the daily ranked track rotation and live opponents.
- If an update is skipped, the daily rotation still creates variation.
- Progression creates no power gap: equal cars; a new player can score daily points within one race.
- One player behaviour that would change what we build next: `TBD: not discussed yet`

**Not building in v1.**

1. The full track editor: v1 ships a minimal in-world editor with flat pieces only (straights, curves, ramps), To publish a track, its builder must first complete a lap on it, and then a bot checks that it can finish it.
2. Community races and tournaments, with organizer points and the organizer wearable: phase 4.
3. New 3D track pieces (vertical arcs, tubes, loops). `[agent-decided]`

Standing non-goal: never cars that are faster for paying or for rewards, because skill must decide. (S01 deck)

**Top risk + fallback.**

Top risk: input latency on phone networks, because the client only draws server state 100 ms in the past and never predicts. Fallback: `TBD:` measure race feel on a phone over mobile data first. `[agent-decided]`
