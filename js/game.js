import * as THREE from 'three';
import { buildRhombicuboctahedron, buildMesh } from './geometry.js';
import { RollingShape } from './roller.js?v=1';
import { findPath, generateObstacleGrid } from './maze.js?v=26';
import { Renderer2D } from './renderer2d.js?v=32';
import { agent2SetupState, agent2Sense, agent2ChooseMove, pickScatteredGoals } from './agent2.js?v=92';
import { agent3SetupState, agent3Sense, agent3ChooseMove, agent3GenerateMap } from './agent3.js?v=7';
import { agent4SetupState, agent4Sense, agent4ChooseMove, agent4GenerateMap, agent4CreateRng, scaledMinComponents } from './agent4.js?v=17';
import { compareSetupState, compareChooseMove, compareSense, compareAnyGoalSensed, compareUnlockSharedVision, compareCheckStuckRacers, compareUpdateClusterSettle, compareMarkGoalVisited } from './compare.js?v=13';
import { buildXlsxDataUrl } from './xlsx-export.js?v=2';

const FORWARD = new THREE.Vector3(0, 0, -1);
const BACKWARD = new THREE.Vector3(0, 0, 1);
const LEFT = new THREE.Vector3(-1, 0, 0);
const RIGHT = new THREE.Vector3(1, 0, 0);
const UP = new THREE.Vector3(0, 1, 0);
const PITCH_AXIS = new THREE.Vector3(1, 0, 0);

const MAP_DIR_DELTAS = {
  forward: { dx: 0, dy: -1, vec: FORWARD },
  back: { dx: 0, dy: 1, vec: BACKWARD },
  left: { dx: -1, dy: 0, vec: LEFT },
  right: { dx: 1, dy: 0, vec: RIGHT },
};

const SPEED_PRESETS = {
  slow: { tumbleDuration: 130, pauseBetween: 25, moveGap: 45 },
  normal: { tumbleDuration: 80, pauseBetween: 14, moveGap: 22 },
  fast: { tumbleDuration: 45, pauseBetween: 7, moveGap: 9 },
};

const TRACK_LANE_COUNT = 16;
const MAX_RACERS = Math.floor(TRACK_LANE_COUNT / 2);
const MAP_MAX_RACERS = 20;
const TRACK_LENGTH = 120;
const TRACK_LANES = Array.from({ length: TRACK_LANE_COUNT }, (_, i) => i);
// A curated "caution" family (warm, saturated) so obstacles always pop
// against both the pastel shape and the light road, instead of a
// narrow-hue random HSL that read as muddy on a dark background.
const OBSTACLE_COLORS = [0xe8604f, 0xf0a03c, 0xd94f7a];
const SAFE_START_ROWS = 8;
const SAFE_FINISH_ROWS = 6;
const RACER_COLORS = [0xf28b82, 0xfbbc04, 0xffd666, 0x81c995, 0x78d9ec, 0x8ab4f8, 0xc58af9, 0xf07bb5];
// Agent mode 4's fixed body-color palette (see agent4ColorPalette) - sized
// well past the largest possible racer count (4 tasks x 5 cells = 20) so
// every index a real session could ever use has its own slot.
const AGENT4_PALETTE_SIZE = 30;
const AGENT4_PALETTE_STORAGE_KEY = 'hexrun-agent4-palette';
// Compare mode's own default obstacle-generation probability - matches
// generateObstacleGrid's own default (used as-is by every other
// obstacle-based mode), but compare's is user-adjustable per session (see
// setCompareObstacleProbability) and saved/loaded with the map, so it lives
// as a per-instance field (compareObstacleProbability) seeded from this
// constant rather than being read directly.
const DEFAULT_COMPARE_OBSTACLE_PROBABILITY = 0.32;

// Each maze room/passage is expanded into MAZE_RATIO x MAZE_RATIO movement
// cells, so every corridor is MAZE_RATIO steps wide - at MAZE_RATIO=2 that's
// 2x the forward step, i.e. 4 edge-lengths, since one step is always
// exactly 2 edge-lengths.
const MAZE_RATIO = 2;
const MAP_SIZE = 21;

const CAMERA_RADIUS_MIN = 3;
const CAMERA_RADIUS_MAX = 420;
const CAMERA_RADIUS_DEFAULT = 25;
const CAMERA_ELEVATION_DEFAULT = 0.5; // radians above horizontal
const CAMERA_ELEVATION_MIN = 0.06; // just above ground level
const CAMERA_ELEVATION_MAX = 1.48; // near-overhead, high-angle view
const ORBIT_SPEED = 0.006;
const TILT_SPEED = 0.006;
const ZOOM_LOG_SPEED = 0.0022; // multiplicative zoom - constant feel across the whole range
const CAMERA_FOLLOW_TAU_MS = 190; // exponential smoothing time-constant
const CAMERA_DRAG_TAU_MS = 40;
const CAMERA_RETURN_DELAY_MS = 5000;
const CAMERA_LOOK_AHEAD_ROWS = 4;

export class Game {
  constructor(canvas, { onStats } = {}) {
    this.canvas = canvas;
    this.canvas2d = document.getElementById('scene2d');
    this.onStats = onStats || (() => {});
    this.running = true;
    this.gameType = 'map';
    this.view = '3d';
    this.pendingGapMs = 0;
    this.racerCount = 8;
    // Agent mode 4's racer-count select repurposes into a task-count
    // control instead (see main.js) - each task is one goal line, and the
    // session's actual racerCount is derived from however many goals that
    // many lines end up carving (see _setupMapMode).
    this.agent4TaskCount = 2;
    // Agent mode 4's own configurable map edge length (a floor, not a hard
    // cap - see agent4.js's neededMapSize) and RNG seed. -1 means "pick a
    // fresh random seed every reset"; any other integer reuses that exact
    // seed. With the seed, map size, and task count all fixed, a whole run
    // - map layout, spawn positions, robot-type assignment, and every
    // movement tie-break - is fully reproducible; see _setupMapMode, which
    // creates the actual agent4Rng from this seed each reset, and
    // agent4LastSeed, which records whichever seed actually got used (even
    // when this was -1) so a random run can still be saved/reproduced.
    this.agent4MapSize = 8;
    this.agent4Seed = -1;
    this.agent4LastSeed = null;
    // Comparison-experiment mode ("对比试验") - the map is generated exactly
    // like agent2's (one scattered goal per racer, session racerCount is the
    // plain user-set racer count, not derived from tasks/lines), just with
    // its own configurable size/seed instead of agent2's fixed size and
    // unseeded Math.random - see _setupMapMode and js/compare.js.
    // compareMode ('a'/'b'/'c'/'d') picks which routing logic every racer
    // uses this session - see js/compare.js for what each one actually does
    // (A withholds shared vision until a goal is reached; B disables the
    // endgame yield mechanism entirely, so a permanently blocked racer never
    // finishes; C keeps yielding enabled but a 'reached' racer keeps
    // repositioning within the goal cluster instead of freezing forever;
    // D is the untouched fully-shared-vision, yield-enabled, freeze-on-
    // arrival baseline every other mode is compared against).
    this.compareMapSize = 8;
    this.compareSeed = -1;
    this.compareLastSeed = null;
    this.compareMode = 'a';
    // User-adjustable (see setCompareObstacleProbability) and saved/loaded
    // with the map (see saveCompareMap/loadCompareMapConfig) - unlike every
    // other obstacle-based mode, which just uses generateObstacleGrid's own
    // built-in default.
    this.compareObstacleProbability = DEFAULT_COMPARE_OBSTACLE_PROBABILITY;
    // Whether saveCompareMap's trace .json also gets downloaded - off by
    // default (it's the biggest of the three files and most people saving a
    // map just want the config+screenshot). Toggled by a hidden keyboard
    // shortcut (Ctrl+Shift+Z, see main.js) with no UI indicator by design -
    // see toggleCompareTraceDownload.
    this.compareDownloadTraceOnSave = false;
    // A fixed-length palette of AGENT4_PALETTE_SIZE colors, shared across
    // every agent-4 session on this machine - racer id `i` always uses
    // palette[i % length], so a given index's color never shifts just
    // because the task count changed the total racer count around it, and
    // never resets to some freshly-computed default either: it's loaded
    // once from localStorage here (falling back to stable golden-ratio-hue
    // defaults the very first time), and every edit (the color panel) or
    // load (loadAgent4MapConfig) writes straight back to localStorage too -
    // see _agent4LoadPalette/_agent4SavePalette.
    this.agent4ColorPalette = this._agent4LoadPalette();
    this.mapStrategy = 'compare';
    this._cameraManualUntil = 0;

    this._setupScene();
    this._setupShape();
    this._setupCameraControls();
    this.renderer2d = this.canvas2d ? new Renderer2D(this.canvas2d, this) : null;
    this._setupMapMode();
    this._reportStats();

    this._resizeHandler = () => this._onResize();
    window.addEventListener('resize', this._resizeHandler);
    this._onResize();

    this._keyHandler = (e) => this._onKeyDown(e);
    window.addEventListener('keydown', this._keyHandler);

    this._lastT = performance.now();
    this._rafId = requestAnimationFrame((t) => this._tick(t));
  }

  setSpeed(name) {
    this.speedName = name;
    const preset = SPEED_PRESETS[name] || SPEED_PRESETS.normal;
    this.shape.tumbleDuration = preset.tumbleDuration;
    this.shape.pauseBetween = preset.pauseBetween;
    this.moveGap = preset.moveGap;
    if (this.trackRacers) {
      for (const racer of this.trackRacers) {
        racer.shape.tumbleDuration = preset.tumbleDuration;
        racer.shape.pauseBetween = preset.pauseBetween;
      }
    }
    if (this.mapRacers) {
      for (const racer of this.mapRacers) {
        racer.shape.tumbleDuration = preset.tumbleDuration;
        racer.shape.pauseBetween = preset.pauseBetween;
      }
    }
  }

  setRacerCount(count) {
    const nextCount = Math.max(1, Math.min(this.getMaxRacers(), Math.round(count) || 1));
    if (nextCount === this.racerCount) return this.racerCount;
    this.racerCount = nextCount;
    this.reset();
    return this.racerCount;
  }

  getMaxRacers() {
    return this.gameType === 'map' ? MAP_MAX_RACERS : MAX_RACERS;
  }

  setAgent4TaskCount(count) {
    const nextCount = Math.max(1, Math.min(4, Math.round(count) || 1));
    if (nextCount === this.agent4TaskCount) return this.agent4TaskCount;
    this.agent4TaskCount = nextCount;
    this.reset();
    return this.agent4TaskCount;
  }

  setAgent4MapSize(size) {
    const nextSize = Math.max(4, Math.min(40, Math.round(size) || 4));
    if (nextSize === this.agent4MapSize) return this.agent4MapSize;
    this.agent4MapSize = nextSize;
    this.reset();
    return this.agent4MapSize;
  }

  // -1 means "random every reset"; any other (whole) number pins the exact
  // seed used from then on, making every subsequent reset reproduce the
  // identical map/spawn/routing given the same map size and task count.
  setAgent4Seed(seed) {
    const n = Math.round(seed);
    const nextSeed = Number.isFinite(n) ? Math.max(-1, n) : -1;
    if (nextSeed === this.agent4Seed) return this.agent4Seed;
    this.agent4Seed = nextSeed;
    this.reset();
    return this.agent4Seed;
  }

  setCompareMapSize(size) {
    const nextSize = Math.max(4, Math.min(40, Math.round(size) || 4));
    if (nextSize === this.compareMapSize) return this.compareMapSize;
    this.compareMapSize = nextSize;
    this.reset();
    return this.compareMapSize;
  }

  // -1 means "random every reset"; any other (whole) number pins the exact
  // seed used from then on, making every subsequent reset reproduce the
  // identical map/goal layout (see the rng passed into pickScatteredGoals in
  // _setupMapMode) given the same map size and racer count. Movement itself
  // isn't seeded - the routing logics reused from agent2 (see compare.js)
  // still use plain Math.random for their own tie-breaks, same as agent2
  // does today.
  setCompareSeed(seed) {
    const n = Math.round(seed);
    const nextSeed = Number.isFinite(n) ? Math.max(-1, n) : -1;
    if (nextSeed === this.compareSeed) return this.compareSeed;
    this.compareSeed = nextSeed;
    this.reset();
    return this.compareSeed;
  }

  setCompareMode(mode) {
    const next = ['a', 'b', 'c', 'd'].includes(mode) ? mode : 'a';
    if (next === this.compareMode) return this.compareMode;
    this.compareMode = next;
    this.reset();
    return this.compareMode;
  }

  // Clamped well short of generateObstacleGrid's own breaking point (it
  // gives up after 300 failed attempts at finding a connected layout, which
  // gets more likely the higher this goes, especially on a small map) - 0.6
  // is already a noticeably dense, maze-like map.
  setCompareObstacleProbability(p) {
    const n = Number(p);
    const next = Number.isFinite(n) ? Math.max(0, Math.min(0.6, n)) : DEFAULT_COMPARE_OBSTACLE_PROBABILITY;
    if (next === this.compareObstacleProbability) return this.compareObstacleProbability;
    this.compareObstacleProbability = next;
    this.reset();
    return this.compareObstacleProbability;
  }

  // Builds this round's trace frame (see compareTrace/_setupMapMode) and
  // appends it - `beforePositions` is the snapshot _tick took right before
  // this round's decisions ran, so a racer's movingDir is just "did bx/by
  // change, and by how much", with dx/dy reported directly rather than
  // guessing a compass label onto the game's own grid axes.
  //
  // exploredMask is the FULL current shared-vision state (every cell,
  // discovered or not, this round) - not a diff against the previous round
  // - run-length-encoded via _rleEncodeGrid so recording the whole grid
  // every single round doesn't mean paying blocksX*blocksY cost per round:
  // exploration only ever grows and stays in large contiguous blocks, so
  // the encoded form stays tiny (a handful of numbers) even deep into a
  // long run on a big map. See _rleEncodeGrid's own comment for the exact
  // format and how to decode it back into a full grid.
  // Returns the racer's remaining A* route ahead of its current cell, as
  // plain [x,y] pairs, or null if it has none worth drawing - see the call
  // site's comment for why this can't just be a fixed slice(1)/slice(N).
  _compareRemainingPath(r) {
    if (r.status === 'reached' || r.compareStuck || !r.path || r.path.length < 2) return null;
    let idx = r.path.findIndex((c) => c.fx === r.bx && c.fy === r.by);
    if (idx === -1) idx = 0;
    const remaining = r.path.slice(idx + 1);
    return remaining.length ? remaining.map((c) => [c.fx, c.fy]) : null;
  }

  // Pushed once, right at setup, before anything has run - round 0, the
  // pristine starting layout (nobody has a route or a direction yet).
  // Without this, frames[] started at round 1, which is already the result
  // of everyone's FIRST exploration step - there was no way to see the
  // actual starting positions in the exported/replayed trace at all. Not a
  // counted round: it doesn't touch compareStats, and totalRounds/
  // completedAtRound still mean exactly what they always have (tickCount's
  // value) - this is simply frames[0], one extra entry ahead of round 1's.
  //
  // exploredMask here is each racer's own starting cell + its 4 neighbours,
  // pre-marked as explored - mirroring what agent2Sense (called at the very
  // top of every real decision) would mark the instant round 1 actually
  // runs, computed here a beat early purely for the export/replay's sake so
  // it shows "everyone already knows their own immediate surroundings" from
  // frame 0 rather than a blank round 0 abruptly filling in at round 1. This
  // is a LOCAL, read-only computation - it never touches the real
  // game.agent2Sensed or the live ground highlight, both of which correctly
  // stay untouched until the game actually starts running (see
  // Game#_setupMapMode's ground-canvas setup).
  //
  // Mode A pre-unlock is the one case this must skip: nothing is supposed
  // to be shared there until a racer actually reaches a goal (see
  // compareSense/compareUnlockSharedVision) - round 0 can never be past
  // that unlock (it happens at setup, before anything has run), so mode A's
  // frame 0 stays entirely blank, consistent with every other pre-unlock
  // frame instead of showing a moment of "sharing" that then vanishes again
  // for however many rounds until the real unlock.
  _compareRecordInitialFrame() {
    const { blocksX, blocksY } = this.blockGrid;
    const initialShared = new Set();
    if (this.compareMode !== 'a') {
      for (const r of this.mapRacers) {
        initialShared.add(`${r.bx},${r.by}`);
        for (const { dx, dy } of Object.values(MAP_DIR_DELTAS)) initialShared.add(`${r.bx + dx},${r.by + dy}`);
      }
    }
    this.compareTrace.push({
      round: 0,
      exploredMask: this._rleEncodeGrid(blocksX, blocksY, (x, y) => initialShared.has(`${x},${y}`)),
      racers: this.mapRacers.map((r) => ({
        id: r.id, bx: r.bx, by: r.by, status: r.status, movingDir: null, path: null,
      })),
      yields: [],
    });
  }

  _compareRecordTraceFrame(beforePositions) {
    const { blocksX, blocksY } = this.blockGrid;
    const exploredMask = this._rleEncodeGrid(blocksX, blocksY, (x, y) => this.agent2Sensed.has(`${x},${y}`));
    const racers = this.mapRacers.map((r, i) => {
      const prev = beforePositions[i];
      const dx = r.bx - prev.bx, dy = r.by - prev.by;
      return {
        id: r.id,
        bx: r.bx,
        by: r.by,
        // 'stuck' is synthetic - a live racer object only ever has status
        // 'solving' or 'reached' (see compareCheckStuckRacers, which sets the
        // separate compareStuck flag instead of touching status itself, since
        // plenty of other code keys off status being only those two values).
        // Exported here as a third status so a stuck racer reads unambiguously
        // rather than looking like it's still actively searching.
        status: r.compareStuck ? 'stuck' : r.status,
        movingDir: (dx || dy) ? { dx, dy } : null,
        // A 'reached' racer's dots are cleared the instant it settles (see
        // _applyMapMove's arrival handling) even though racer.path itself is
        // left stale - null it here too so this matches what's actually
        // shown, not the raw field. For a still-solving racer, racer.path is
        // wherever it was last planned FROM - compare mode's routing
        // (compareChooseMoveImpl in js/compare.js) fully re-plans it fresh
        // every tick BEFORE applying that tick's move, so by the time this
        // runs (after the move), the racer's current cell can sit at path[0] (didn't move
        // this tick) or path[1] (did) depending on timing - there's no fixed
        // offset that's always right. Locate the racer's actual current cell
        // in its own path and drop everything through it, same end result as
        // the live dots' path.slice(1) (which runs right when the route is
        // computed, before any move, so the current cell is always at [0]).
        path: this._compareRemainingPath(r),
      };
    });
    const yields = this.compareStats.pendingYields;
    this.compareStats.pendingYields = [];
    this.compareTrace.push({ round: this.compareStats.tickCount, exploredMask, racers, yields });
  }

  // Run-length-encodes a blocksX x blocksY boolean grid (row-major, index =
  // y*blocksX+x) as an array of alternating run lengths, always starting
  // with however many cells are false (possibly 0) - e.g. for blocksX=4 the
  // rows [F,F,F,T] [T,F,T,T] flatten to F,F,F,T,T,F,T,T -> run lengths
  // [3,2,1,2]. Decoding: start with value=false, consume the runs in order,
  // emitting that many of the CURRENT value each time and flipping value
  // between runs - the array's own length says nothing about which value
  // came last, so a decoder just keeps going until it has emitted
  // blocksX*blocksY cells total.
  _rleEncodeGrid(blocksX, blocksY, isSet) {
    const total = blocksX * blocksY;
    const runs = [];
    let current = false;
    let count = 0;
    for (let i = 0; i < total; i++) {
      const bit = isSet(i % blocksX, Math.floor(i / blocksX));
      if (bit === current) {
        count++;
      } else {
        runs.push(count);
        current = bit;
        count = 1;
      }
    }
    runs.push(count);
    return runs;
  }

  // The full per-round recording for saveCompareMap's trace export: static
  // map/racer info once at the top (walls, goals, each racer's fixed body
  // and path-dot colors), then compareTrace verbatim - every round's racer
  // positions/status/intended movement/current A*-dot path, the FULL
  // shared-vision state (see _rleEncodeGrid - every round on its own, not a
  // diff against the last one, but compact regardless), and any yield
  // events, so any single round can be reconstructed and inspected in
  // isolation without needing to replay every round before it.
  _compareBuildTraceExport() {
    const { blocksX, blocksY, blockOpen } = this.blockGrid;
    const walls = [];
    for (let y = 0; y < blocksY; y++) {
      for (let x = 0; x < blocksX; x++) {
        if (!blockOpen(x, y)) walls.push([x, y]);
      }
    }
    return {
      kind: 'hexrun-compare-trace',
      version: 1,
      mapSize: this.compareMapSize,
      blocksX,
      blocksY,
      obstacleProbability: this.compareObstacleProbability,
      seed: this.compareLastSeed,
      compareMode: this.compareMode,
      walls,
      goals: this.mapGoals.map((g) => [g.bx, g.by]),
      racers: this.mapRacers.map((r, i) => ({
        id: r.id,
        startBx: this.compareInitialSnapshot?.[i]?.bx ?? null,
        startBy: this.compareInitialSnapshot?.[i]?.by ?? null,
        bodyColor: this.getAgent4RacerColorHex(r.id),
        pathColor: this._pathColorHex(i),
      })),
      discoveredAtRound: this.compareStats?.discoveredAt ?? null,
      completedAtRound: this.compareStats?.completedAt ?? null,
      totalYields: this.compareStats?.yieldCount ?? 0,
      totalRounds: this.compareStats?.tickCount ?? 0,
      // Only ever non-empty in mode B (no yielding) - the ids of racers that
      // got permanently stuck behind a goal nobody would vacate rather than
      // ever settling on one themselves. completedAtRound still fires once
      // every OTHER racer has reached and these are marked, so a mode B run
      // that can't fully finish still settles instead of running forever.
      unreachableRacerIds: this.compareStats?.stuckRacerIds ?? [],
      // Documented here (not just in code comments) since this file is
      // meant to stand on its own: each frame's racer status is "solving",
      // "reached", or (mode B only) "stuck" - permanently unable to reach a
      // goal, see unreachableRacerIds above. Each frame's movingDir is
      // {dx, dy} in grid-cell units (one of {dx:1,dy:0}/{dx:-1,dy:0}/
      // {dx:0,dy:1}/{dx:0,dy:-1}), not a compass label - dx is the map's own
      // bx axis, dy its by axis. Each frame's exploredMask is that round's FULL
      // shared-vision state (every one of blocksX*blocksY cells, row-major,
      // index = y*blocksX+x), run-length-encoded as alternating
      // [falseRunLength, trueRunLength, falseRunLength, ...] (the first run
      // is always "false", even if 0 cells long) - decode by walking the
      // grid in that same row-major order, emitting `false` for the first
      // run's length, then `true` for the next, alternating, until all
      // blocksX*blocksY cells are filled in.
      frames: this.compareTrace || [],
    };
  }

  // Builds AGENT4_PALETTE_SIZE default colors (golden-ratio hue steps, so
  // they're spread evenly and every index's default is stable on its own,
  // independent of every other slot) and overlays whatever a previous
  // session already saved to localStorage on top - a stored value is kept
  // even if it came from a differently-sized palette (only the specific
  // indices it actually had are used), and any leftover slots just get
  // their own default. Malformed/missing storage is silently treated as
  // "nothing saved yet".
  _agent4LoadPalette() {
    const palette = Array.from({ length: AGENT4_PALETTE_SIZE }, (_, i) =>
      new THREE.Color().setHSL((i * 0.61803398875) % 1, 0.65, 0.55).getHex());
    try {
      const raw = localStorage.getItem(AGENT4_PALETTE_STORAGE_KEY);
      const saved = raw ? JSON.parse(raw) : null;
      if (Array.isArray(saved)) {
        saved.forEach((hex, i) => {
          if (i >= AGENT4_PALETTE_SIZE) return;
          const n = parseInt(String(hex).replace('#', ''), 16);
          if (Number.isFinite(n)) palette[i] = n;
        });
      }
    } catch { /* localStorage unavailable or corrupt - defaults stand */ }
    return palette;
  }

  _agent4SavePalette() {
    try {
      localStorage.setItem(AGENT4_PALETTE_STORAGE_KEY, JSON.stringify(
        this.agent4ColorPalette.map((n) => `#${n.toString(16).padStart(6, '0')}`)
      ));
    } catch { /* localStorage unavailable (private mode, quota, ...) - not fatal */ }
  }

  _agent4ColorFor(i) {
    return this.agent4ColorPalette[i % this.agent4ColorPalette.length];
  }

  getAgent4RacerColorHex(id) {
    return `#${this._agent4ColorFor(id).toString(16).padStart(6, '0')}`;
  }

  // The A*-path-dots color for racer index `i` - same golden-ratio hue step
  // used when the dots' own materials are built in _setupMapMode, factored
  // out so the compare-mode trace export (see saveCompareMap) can report
  // the exact color the dots are actually drawn in without duplicating the
  // formula.
  _pathColorHex(i) {
    return `#${new THREE.Color().setHSL((i * 0.61803398875) % 1, 0.78, 0.52).getHexString()}`;
  }

  // Fixes the palette slot racer `id` maps to (id % palette length) to
  // `hex` (a number or a "#rrggbb" string), persists the whole palette to
  // localStorage, and repaints every CURRENTLY live racer that shares that
  // slot immediately, without needing a full reset.
  setAgent4RacerColor(id, hex) {
    const n = typeof hex === 'string' ? parseInt(hex.replace('#', ''), 16) : hex;
    if (!Number.isFinite(n)) return;
    const slot = id % this.agent4ColorPalette.length;
    this.agent4ColorPalette[slot] = n;
    this._agent4SavePalette();
    for (const racer of this.mapRacers || []) {
      if (racer.id % this.agent4ColorPalette.length === slot) this._setSolidColor(racer.shape.group, n);
    }
  }

  // Saves the current agent-mode-4 map as two downloaded files: a small
  // JSON recipe (map size, task count, the EXACT seed this run used -
  // agent4LastSeed, not agent4Seed, so a "-1 = random" run is still saved
  // reproducibly - and the full fixed color palette) that
  // loadAgent4MapConfig can turn back into the identical map/spawn/routing/
  // colors, and a PNG snapshot of the map's STARTING layout (walls/goals/
  // cargo plus every racer's initial position and type, from
  // agent4InitialSnapshot) for a quick visual reference - not wherever
  // everyone has moved to since. Only meaningful in agent4 mode.
  saveAgent4Map() {
    if (this.mapStrategy !== 'agent4') return;
    const stamp = `${this.agent4MapSize}x${this.agent4MapSize}-t${this.agent4TaskCount}-seed${this.agent4LastSeed}`;
    const config = {
      kind: 'hexrun-agent4-map',
      version: 3,
      mapSize: this.agent4MapSize,
      taskCount: this.agent4TaskCount,
      seed: this.agent4LastSeed,
      colorPalette: this.agent4ColorPalette.map((n) => `#${n.toString(16).padStart(6, '0')}`),
    };
    this._downloadText(`hexrun-agent4-map-${stamp}.json`, JSON.stringify(config, null, 2), 'application/json');
    const canvas = this._agent4RenderMapCanvas();
    if (canvas) this._downloadDataUrl(`hexrun-agent4-map-${stamp}.png`, canvas.toDataURL('image/png'));
  }

  // Parses and applies a map recipe previously produced by saveAgent4Map,
  // switching into agent mode 4 first if the game isn't already there, then
  // regenerating so the loaded map/spawn/routing exactly reproduce the
  // saved one (same seed, size, and task count in -> same everything out).
  // A loaded palette (colorPalette, or the older per-racer racerColors from
  // version 2) is merged into the CURRENT palette slot-by-slot and saved to
  // localStorage right away, exactly like an edit in the color panel -
  // loading a map is one of the two things allowed to change the shared
  // palette (see agent4ColorPalette). A file with neither field (version 1)
  // leaves the palette untouched.
  loadAgent4MapConfig(raw) {
    const cfg = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!cfg || cfg.kind !== 'hexrun-agent4-map') {
      throw new Error('Not a hexrun agent-4 map file');
    }
    this.agent4MapSize = Math.max(4, Math.min(40, Math.round(cfg.mapSize) || 8));
    this.agent4TaskCount = Math.max(1, Math.min(4, Math.round(cfg.taskCount) || 1));
    const seed = Math.round(cfg.seed);
    this.agent4Seed = Number.isFinite(seed) ? seed : -1;
    const loadedColors = Array.isArray(cfg.colorPalette) ? cfg.colorPalette : cfg.racerColors;
    if (Array.isArray(loadedColors)) {
      loadedColors.forEach((s, i) => {
        if (i >= this.agent4ColorPalette.length) return;
        const n = parseInt(String(s).replace('#', ''), 16);
        if (Number.isFinite(n)) this.agent4ColorPalette[i] = n;
      });
      this._agent4SavePalette();
    }
    if (this.gameType !== 'map') this.switchGameType('map');
    if (this.mapStrategy !== 'agent4') {
      let s = this.mapStrategy;
      for (let i = 0; i < 8 && s !== 'agent4'; i++) s = this.toggleMapStrategy();
    } else {
      this.reset();
    }
  }

  // Saves the current comparison-experiment map the same way saveAgent4Map
  // does (JSON recipe + PNG snapshot), but under its own kind
  // (hexrun-compare-map) - deliberately NOT interchangeable with agent4's
  // hexrun-agent4-map files even though both currently carry a similar
  // shape, since the two modes' maps/recipes are expected to diverge
  // (compare has a plain racerCount and a routing-logic choice; agent4 has
  // task count and goal lines) - see loadMapConfig, which reads a file's
  // kind to route it to the right loader instead of guessing.
  saveCompareMap() {
    if (this.mapStrategy !== 'compare') return;
    const stamp = `${this.compareMapSize}x${this.compareMapSize}-r${this.racerCount}-seed${this.compareLastSeed}`;
    const config = {
      kind: 'hexrun-compare-map',
      version: 2,
      mapSize: this.compareMapSize,
      racerCount: this.racerCount,
      seed: this.compareLastSeed,
      compareMode: this.compareMode,
      obstacleProbability: this.compareObstacleProbability,
      colorPalette: this.agent4ColorPalette.map((n) => `#${n.toString(16).padStart(6, '0')}`),
    };
    this._downloadText(`hexrun-compare-map-${stamp}.json`, JSON.stringify(config, null, 2), 'application/json');
    const canvas = this._compareRenderMapCanvas();
    if (canvas) this._downloadDataUrl(`hexrun-compare-map-${stamp}.png`, canvas.toDataURL('image/png'));
    // Third file: a full frame-by-frame recording of the run so far (empty
    // if it hasn't been run yet) - see _compareBuildTraceExport/compareTrace.
    // Not pretty-printed (unlike the small config file above) - it's meant
    // for a script to read back, not a person, and the indentation/newlines
    // alone can easily double or triple the size of a file already this
    // repetitive. Only downloaded when compareDownloadTraceOnSave is on
    // (Ctrl+Shift+Z, off by default) - see its own comment.
    if (this.compareDownloadTraceOnSave) {
      this._downloadText(`hexrun-compare-map-${stamp}-trace.json`, JSON.stringify(this._compareBuildTraceExport()), 'application/json');
    }
  }

  // Flips compareDownloadTraceOnSave - see its own comment for what it
  // gates and why there's deliberately no on-screen indicator for it.
  toggleCompareTraceDownload() {
    this.compareDownloadTraceOnSave = !this.compareDownloadTraceOnSave;
    return this.compareDownloadTraceOnSave;
  }

  // Exports the current compare-mode map's static info plus the live stats
  // panel's own numbers as a two-sheet .xlsx workbook (see js/xlsx-export.js
  // for the writer itself) - the same underlying values as saveCompareMap's
  // JSON config and the on-screen #compare-stats-panel, just packaged for
  // someone who wants to read or chart them in a spreadsheet instead of
  // parsing JSON or reading them off the screen. Safe to call at any point
  // in a run - stats not reached yet read back as '--', matching the panel.
  exportCompareExcel() {
    if (this.mapStrategy !== 'compare') return;
    const stamp = `${this.compareMapSize}x${this.compareMapSize}-r${this.racerCount}-seed${this.compareLastSeed}`;
    const { blocksX, blocksY, blockOpen } = this.blockGrid;
    let wallCount = 0;
    for (let y = 0; y < blocksY; y++) {
      for (let x = 0; x < blocksX; x++) if (!blockOpen(x, y)) wallCount++;
    }

    const mapRows = [
      ['Metric', 'Value'],
      ['Planning mode', this.compareMode.toUpperCase()],
      ['Map side length (cells)', this.compareMapSize],
      ['Map width', blocksX],
      ['Map height', blocksY],
      ['Obstacle-generation probability', this.compareObstacleProbability],
      ['Wall cells', wallCount],
      ['Random seed', this.compareLastSeed],
      ['Number of robots', this.mapRacers.length],
      ['Number of targets', this.mapGoals.length],
      [''],
      ['Robots'],
      ['ID', 'Start X', 'Start Y', 'Robot color'],
      ...this.mapRacers.map((r, i) => {
        const start = this.compareInitialSnapshot?.[i] || r;
        return [r.id, start.bx, start.by, this.getAgent4RacerColorHex(r.id)];
      }),
    ];

    // Same fields, same fallback-to-'--' rule, as main.js's own
    // updateCompareStatsPanel - see there for why each one reads the way it
    // does (round counts, not timestamps; totalTickMs/tickCount for the
    // average; etc).
    const s = this.compareStats || {};
    const unreachableTargets = s.unreachableTargets ?? 0;
    const totalSteps = this.mapRacers.reduce((sum, r) => sum + r.steps, 0);
    const statsRows = [
      ['Metric', 'Value'],
      ['First-target discovery round', s.discoveredAt ?? '--'],
      ['Post-discovery completion rounds', (s.discoveredAt != null && s.completedAt != null) ? s.completedAt - s.discoveredAt : '--'],
      ['Vacancy-release events', s.yieldCount ?? 0],
      ['Total grid steps', totalSteps],
      ['Total rounds', s.tickCount ?? 0],
      ['Mean planning time per round (ms)', s.tickCount ? Number((s.totalTickMs / s.tickCount).toFixed(3)) : '--'],
      ['Unreachable targets', unreachableTargets],
      ['Repeated observations', this._compareRepeatVisitCount()],
    ];

    const dataUrl = buildXlsxDataUrl([
      { name: 'Map information', rows: mapRows },
      { name: 'Statistics', rows: statsRows },
    ]);
    this._downloadDataUrl(`hexrun-compare-map-${stamp}-data.xlsx`, dataUrl);
  }

  // How many times, in total, some map cell got stepped onto AGAIN after
  // already having been visited once - i.e. total visits across every
  // racer minus how many DISTINCT cells were ever reached. A single
  // aggregate number (not a per-cell breakdown), meant as a rough "how much
  // backtracking/redundant travel happened this run" signal. Derived from
  // each racer's own visitCounts (already tracked live for the exploration
  // heuristics in agent2ExploreStep/agent4's pickTowardUnseen), so this
  // needs no separate per-tick bookkeeping of its own.
  _compareRepeatVisitCount() {
    const combined = new Map();
    for (const r of this.mapRacers) {
      for (const [key, count] of r.visitCounts) {
        combined.set(key, (combined.get(key) || 0) + count);
      }
    }
    let repeats = 0;
    for (const count of combined.values()) repeats += count - 1;
    return repeats;
  }

  // Parses and applies a map recipe previously produced by saveCompareMap -
  // mirrors loadAgent4MapConfig, but for the comparison-experiment mode's
  // own file kind (rejects an agent4 file just as loadAgent4MapConfig
  // rejects a compare one - see loadMapConfig for the shared entry point
  // that picks the right one automatically from a file's kind).
  loadCompareMapConfig(raw) {
    const cfg = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!cfg || cfg.kind !== 'hexrun-compare-map') {
      throw new Error('Not a hexrun comparison-experiment map file');
    }
    this.compareMapSize = Math.max(4, Math.min(40, Math.round(cfg.mapSize) || 8));
    this.racerCount = Math.max(1, Math.min(this.getMaxRacers(), Math.round(cfg.racerCount) || 1));
    const seed = Math.round(cfg.seed);
    this.compareSeed = Number.isFinite(seed) ? seed : -1;
    this.compareMode = ['a', 'b', 'c', 'd'].includes(cfg.compareMode) ? cfg.compareMode : 'a';
    // A file saved before obstacleProbability existed (version 1) has no
    // such field - keeps whatever's already set, same fallback pattern as
    // colorPalette below.
    const prob = Number(cfg.obstacleProbability);
    if (Number.isFinite(prob)) this.compareObstacleProbability = Math.max(0, Math.min(0.6, prob));
    if (Array.isArray(cfg.colorPalette)) {
      cfg.colorPalette.forEach((s, i) => {
        if (i >= this.agent4ColorPalette.length) return;
        const n = parseInt(String(s).replace('#', ''), 16);
        if (Number.isFinite(n)) this.agent4ColorPalette[i] = n;
      });
      this._agent4SavePalette();
    }
    if (this.gameType !== 'map') this.switchGameType('map');
    if (this.mapStrategy !== 'compare') {
      let s = this.mapStrategy;
      for (let i = 0; i < 8 && s !== 'compare'; i++) s = this.toggleMapStrategy();
    } else {
      this.reset();
    }
  }

  // Single entry point for "保存地图"/"打开地图" - both agent4 and compare
  // use the same buttons, so the button handlers don't need to know which
  // mode is active; they just call these, and the mode currently active (to
  // save) or the file's own `kind` (to load) picks the right save/load pair
  // - see saveAgent4Map/loadAgent4MapConfig and saveCompareMap/
  // loadCompareMapConfig for what "not interchangeable" actually means here.
  saveMapConfig() {
    if (this.mapStrategy === 'agent4') return this.saveAgent4Map();
    if (this.mapStrategy === 'compare') return this.saveCompareMap();
  }

  loadMapConfig(raw) {
    const cfg = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (cfg?.kind === 'hexrun-agent4-map') return this.loadAgent4MapConfig(cfg);
    if (cfg?.kind === 'hexrun-compare-map') return this.loadCompareMapConfig(cfg);
    throw new Error('Not a recognized hexrun map file');
  }

  _downloadText(filename, text, mimeType) {
    this._downloadDataUrl(filename, `data:${mimeType};charset=utf-8,${encodeURIComponent(text)}`);
  }

  _downloadDataUrl(filename, dataUrl) {
    const a = document.createElement('a');
    a.href = dataUrl;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  // A self-contained top-down schematic of the current agent-4 map, drawn
  // straight from game-state data (blockGrid/mapGoals/mapCargo/mapPlatforms/
  // agent4InitialSnapshot) onto an offscreen canvas - not a screenshot of
  // the live 3D or 2D view, so it works regardless of which one is on
  // screen and always reflects the map exactly (walls, every goal line in
  // its own color, cargo, platforms) plus every racer's STARTING
  // position/type - agent4InitialSnapshot, not the live mapRacers, so the
  // saved image always shows the map as it began, not wherever everyone
  // has since wandered or settled to.
  _agent4RenderMapCanvas() {
    if (!this.blockGrid || !this.mapGoals) return null;
    const { blocksX, blocksY, blockOpen } = this.blockGrid;
    const cell = Math.max(4, Math.min(18, Math.floor(720 / Math.max(blocksX, blocksY))));
    const pad = 8;
    const headerH = 28;
    const canvas = document.createElement('canvas');
    canvas.width = blocksX * cell + pad * 2;
    canvas.height = blocksY * cell + pad * 2 + headerH;
    const ctx = canvas.getContext('2d');

    ctx.fillStyle = '#f4f6fa';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = '#1c2430';
    ctx.font = '13px monospace';
    ctx.textBaseline = 'top';
    ctx.fillText(
      `hexrun agent4  size=${this.agent4MapSize}  task=${this.agent4TaskCount}  seed=${this.agent4LastSeed}`,
      pad, 8
    );

    const ox = pad, oy = pad + headerH;
    for (let y = 0; y < blocksY; y++) {
      for (let x = 0; x < blocksX; x++) {
        ctx.fillStyle = blockOpen(x, y) ? '#eef1f5' : '#5b6178';
        ctx.fillRect(ox + x * cell, oy + y * cell, cell, cell);
      }
    }

    const LINE_COLORS = ['#e0673d', '#3d9de0', '#5cb85c', '#c9a33d', '#9b6bd6', '#3dc9c0'];
    for (const g of this.mapGoals) {
      ctx.fillStyle = LINE_COLORS[g.groupId % LINE_COLORS.length];
      ctx.fillRect(ox + g.bx * cell, oy + g.by * cell, cell, cell);
    }
    for (const c of this.mapCargo || []) {
      ctx.fillStyle = c.kind === 1 ? '#2f5fa8' : '#a87a2f';
      const m = Math.max(1, Math.floor(cell * 0.2));
      ctx.fillRect(ox + c.bx * cell + m, oy + c.by * cell + m, cell - 2 * m, cell - 2 * m);
    }
    for (const p of this.mapPlatforms || []) {
      ctx.fillStyle = '#8a93ab';
      ctx.fillRect(ox + p.bx * cell, oy + p.by * cell, cell, cell);
    }

    const snapshot = this.agent4InitialSnapshot || [];
    for (const r of snapshot) {
      const cx = ox + r.bx * cell + cell / 2;
      const cy = oy + r.by * cell + cell / 2;
      ctx.fillStyle = this.getAgent4RacerColorHex(r.id);
      ctx.beginPath();
      ctx.arc(cx, cy, cell * 0.4, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = r.robotType === 'B' ? '#111111' : '#ffffff';
      ctx.beginPath();
      ctx.arc(cx, cy, cell * 0.16, 0, Math.PI * 2);
      ctx.fill();
    }

    return canvas;
  }

  // A self-contained top-down schematic of the current comparison-experiment
  // map - mirrors _agent4RenderMapCanvas above, minus the goal-line/cargo/
  // platform/robot-type furniture agent4 has and compare doesn't (compare's
  // goals are agent2-style scattered singles, one per racer, with no groups
  // or types), and using compareInitialSnapshot for starting positions.
  _compareRenderMapCanvas() {
    if (!this.blockGrid || !this.mapGoals) return null;
    const { blocksX, blocksY, blockOpen } = this.blockGrid;
    const cell = Math.max(4, Math.min(18, Math.floor(720 / Math.max(blocksX, blocksY))));
    const pad = 8;
    const headerH = 28;
    const canvas = document.createElement('canvas');
    canvas.width = blocksX * cell + pad * 2;
    canvas.height = blocksY * cell + pad * 2 + headerH;
    const ctx = canvas.getContext('2d');

    ctx.fillStyle = '#f4f6fa';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = '#1c2430';
    ctx.font = '13px monospace';
    ctx.textBaseline = 'top';
    ctx.fillText(
      `hexrun 对比试验  size=${this.compareMapSize}  racers=${this.racerCount}  mode=${this.compareMode}  prob=${this.compareObstacleProbability}  seed=${this.compareLastSeed}`,
      pad, 8
    );

    const ox = pad, oy = pad + headerH;
    for (let y = 0; y < blocksY; y++) {
      for (let x = 0; x < blocksX; x++) {
        ctx.fillStyle = blockOpen(x, y) ? '#eef1f5' : '#5b6178';
        ctx.fillRect(ox + x * cell, oy + y * cell, cell, cell);
      }
    }

    ctx.fillStyle = '#35b88a';
    for (const g of this.mapGoals) {
      ctx.fillRect(ox + g.bx * cell, oy + g.by * cell, cell, cell);
    }

    const snapshot = this.compareInitialSnapshot || [];
    for (const r of snapshot) {
      const cx = ox + r.bx * cell + cell / 2;
      const cy = oy + r.by * cell + cell / 2;
      ctx.fillStyle = this.getAgent4RacerColorHex(r.id);
      ctx.beginPath();
      ctx.arc(cx, cy, cell * 0.4, 0, Math.PI * 2);
      ctx.fill();
    }

    return canvas;
  }

  toggle() {
    this.running = !this.running;
    return this.running;
  }

  toggleMapStrategy() {
    const order = ['path', 'explore', 'agent', 'agent2', 'agent3', 'agent4', 'compare'];
    const previous = this.mapStrategy;
    this.mapStrategy = order[(order.indexOf(this.mapStrategy) + 1) % order.length];
    if (this.gameType === 'map') {
      // agent2, agent3, agent4, and compare each build a completely
      // different map layout from every other strategy's single shared goal
      // AND from each other (scattered cluster vs. separate cargo-lined goal
      // lines vs. compare's own sized/seeded scattered cluster - currently
      // identical to agent2's shape but tracked separately since its size/
      // seed diverge from agent2's fixed/unseeded ones) - crossing any of
      // those boundaries needs a full regeneration, not just clearing each
      // racer's memory.
      const mapLayoutClass = (s) => (s === 'agent2' || s === 'agent3' || s === 'agent4' || s === 'compare') ? s : 'shared';
      if (mapLayoutClass(previous) !== mapLayoutClass(this.mapStrategy)) {
        this._teardownMapMode();
        this._setupMapMode();
        this._reportStats();
        return this.mapStrategy;
      }
      this.agentGoalKnown = false;
      this.agentTrail = null;
      for (const racer of this.mapRacers) {
        racer.path = null;
        racer.pathIndex = 0;
        racer.blockedAttempts = 0;
        racer.avoidCell = null;
        racer.avoidSteps = 0;
        racer.visitCounts = new Map([[`${racer.bx},${racer.by}`, 1]]);
        racer.trail = [{ fx: racer.bx, fy: racer.by }];
        this._updateMapPathDots(racer, null);
      }
    }
    return this.mapStrategy;
  }

  // Swaps between the 3D WebGL view and the flat 2D top-down view. Both draw
  // the same underlying game state; only the render target changes.
  toggleView() {
    if (!this.renderer2d) return this.view;
    this.view = this.view === '3d' ? '2d' : '3d';
    const is2d = this.view === '2d';
    this.canvas.style.display = is2d ? 'none' : 'block';
    this.canvas2d.style.display = is2d ? 'block' : 'none';
    this._onResize();
    return this.view;
  }

  // Switches between the endless-runner "track" mode and the maze-goal
  // "map" mode, tearing down whichever mode's scene objects are currently
  // present and building the other's fresh.
  switchGameType(type) {
    if (type === this.gameType) return this.gameType;
    if (this.gameType === 'track') this._teardownTrackMode();
    else this._teardownMapMode();

    this.gameType = type;
    this.racerCount = Math.min(this.racerCount, this.getMaxRacers());
    this.pendingGapMs = 0;

    if (type === 'track') this._setupTrackMode();
    else this._setupMapMode();

    this._cameraManualUntil = 0;
    if (type === 'map') this._camTarget.set(0, this.apothem, 0);
    this._reportStats();
    return this.gameType;
  }

  reset() {
    this.pendingGapMs = 0;
    if (this.gameType === 'track') {
      this._teardownTrackMode();
      this._setupTrackMode();
    } else {
      this._teardownMapMode();
      this._setupMapMode();
    }
    this._cameraManualUntil = 0;
    if (this.gameType === 'map') this._camTarget.set(0, this.apothem, 0);
    this._reportStats();
  }

  dispose() {
    cancelAnimationFrame(this._rafId);
    window.removeEventListener('resize', this._resizeHandler);
    window.removeEventListener('keydown', this._keyHandler);
    this._teardownCameraControls();
    this.renderer.dispose();
  }

  _reportStats() {
    if (this.gameType === 'track') {
      this.onStats({
        gameType: 'track',
        leaderDistance: Math.max(0, ...this.trackRacers.map((r) => r.row)),
        trackLength: TRACK_LENGTH,
        finished: this.trackRacers.filter((r) => r.finished).length,
        racers: this.trackRacers.length,
      });
    } else {
      this.onStats({
        gameType: 'map',
        steps: this.mapRacers.reduce((sum, racer) => sum + racer.steps, 0),
        finished: this.mapGoals.filter(g => this.mapRacers.some(r => r.bx === g.bx && r.by === g.by)).length,
        racers: this.mapRacers.length,
      });
    }
  }

  _setupScene() {
    const renderer = new THREE.WebGLRenderer({
      canvas: this.canvas,
      antialias: true,
      alpha: false,
    });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.12;
    this.renderer = renderer;

    const scene = new THREE.Scene();
    // A soft daylight sky rather than a night backdrop - the previous
    // near-black background/fog and modest light levels made the whole
    // scene read as dim regardless of any one object's color.
    const skyColor = 0xdbe7f0;
    scene.background = new THREE.Color(skyColor);
    scene.fog = new THREE.Fog(skyColor, 70, 700);
    this.scene = scene;

    const camera = new THREE.PerspectiveCamera(52, 1, 0.1, 1400);
    this.camera = camera;

    const hemi = new THREE.HemisphereLight(0xfff8ee, 0xaab2c0, 0.95);
    scene.add(hemi);

    // A real-time shadow map re-projected every frame from a light that
    // keeps translating with the shape produces visible swimming/flicker
    // (especially from oblique angles, where the ground fills the view).
    // Soft round "contact shadow" decals underneath the shape and each
    // obstacle look just as good here and are perfectly stable.
    const sun = new THREE.DirectionalLight(0xfff4e0, 1.5);
    sun.position.set(-6, 12, 8);
    scene.add(sun);
    scene.add(sun.target);
    this.sun = sun;

    const fill = new THREE.DirectionalLight(0xcfe0ee, 0.55);
    fill.position.set(8, 6, -6);
    scene.add(fill);

    this.shadowTexture = this._createBlobShadowTexture();
  }

  _createBlobShadowTexture() {
    const size = 128;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    const gradient = ctx.createRadialGradient(
      size / 2, size / 2, 0,
      size / 2, size / 2, size / 2
    );
    gradient.addColorStop(0, 'rgba(0,0,0,0.5)');
    gradient.addColorStop(0.7, 'rgba(0,0,0,0.28)');
    gradient.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, size, size);
    return new THREE.CanvasTexture(canvas);
  }

  _makeBlobShadow(radius) {
    const geo = new THREE.PlaneGeometry(radius * 2, radius * 2);
    const mat = new THREE.MeshBasicMaterial({
      map: this.shadowTexture,
      transparent: true,
      depthWrite: false,
    });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.rotation.x = -Math.PI / 2;
    return mesh;
  }

  _setupShape() {
    this.rhombi = buildRhombicuboctahedron(1.4);
    this.apothem = this.rhombi.apothem;

    const meshGroup = buildMesh(this.rhombi);
    meshGroup.position.set(0, this.apothem, 0);
    this.scene.add(meshGroup);
    // Racer 0 reuses this one long-lived group across every mode/strategy
    // switch (see _setupTrackMode/_setupMapMode below) rather than being
    // rebuilt each time, so its original per-face rainbow palette is
    // snapshotted once here - anything that overwrites part of it (agent
    // mode 4's per-triangle robot-type tint) can be cleanly reverted by
    // restoring from this snapshot instead of having to rebuild the mesh.
    this._defaultRacer0Colors = meshGroup.children[0].geometry.attributes.color.array.slice();

    this.shapeShadow = this._makeBlobShadow(this.apothem * 1.15);
    this.shapeShadow.position.set(0, 0.02, 0);
    this.scene.add(this.shapeShadow);

    this.shape = new RollingShape(this.rhombi, meshGroup);
    this.setSpeed('normal');

    this.shape.onMoveComplete = () => {
      this.pendingGapMs = this.moveGap;
    };

    // Measure the real forward step and lane width from the physics itself
    // (rather than hardcoding a value) by dry-running a couple of moves on a
    // throwaway transform. Forward/back/left/right all cover the same
    // distance per double-tumble, by the shape's symmetry.
    this.forwardStep = this._measureStep(FORWARD, 'z');
    this.laneWidth = this._measureStep(RIGHT, 'x');

    const primary = this.rhombi.faces.find((f) => f.type === 'primary');
    const v0 = this.rhombi.vertices[primary.idxs[0]];
    const v1 = this.rhombi.vertices[primary.idxs[1]];
    this.edgeLength = v0.distanceTo(v1);
    // One unit is exactly four solid edge lengths expressed as logical rows.
    this.obstacleGapUnitRows = Math.max(1, Math.round((4 * this.edgeLength) / this.forwardStep));
  }

  _measureStep(dir, axis) {
    const probe = {
      position: new THREE.Vector3(0, this.apothem, 0),
      quaternion: new THREE.Quaternion(),
    };
    const shape = new RollingShape(this.rhombi, probe, {
      tumbleDuration: 1,
      pauseBetween: 0,
    });
    shape.startMove(dir);
    for (let i = 0; i < 8 && shape.isBusy(); i++) shape.update(10);
    return Math.abs(probe.position[axis]);
  }

  // ---------------------------------------------------------------------
  // Track mode: a finite 16-lane autonomous race.
  // ---------------------------------------------------------------------

  _setupTrackMode() {
    if (this.cameraOrbit) {
      this.cameraOrbit.theta = 0;
      this.cameraOrbit.elevation = 0.46;
      this.cameraOrbit.radius = 168;
    }
    this._resetRacer0Colors(); // undo any agent-mode-4 triangle tint left over from map mode
    this.finishOrder = [];
    this.trackLength = TRACK_LENGTH;
    this.obstacles = [];
    this.trackRacers = [];
    const trackWidth = this.laneWidth * TRACK_LANE_COUNT;
    const trackWorldLength = TRACK_LENGTH * this.forwardStep;
    const groundGeo = new THREE.PlaneGeometry(trackWidth, trackWorldLength + this.forwardStep * 2);
    const groundMat = new THREE.MeshStandardMaterial({
      color: 0xa3aab8,
      roughness: 0.95,
    });
    const ground = new THREE.Mesh(groundGeo, groundMat);
    ground.rotation.x = -Math.PI / 2;
    ground.position.set(0, 0, -trackWorldLength / 2);
    this.scene.add(ground);
    this.ground = ground;

    const dividerGeo = new THREE.BoxGeometry(0.08, 0.02, trackWorldLength);
    const dividerMat = new THREE.MeshStandardMaterial({
      color: 0xf6f3ec,
      roughness: 0.8,
    });
    this.trackDividers = Array.from({ length: TRACK_LANE_COUNT - 1 }, (_, i) => i + 0.5).map((boundary) => {
      const divider = new THREE.Mesh(dividerGeo, dividerMat);
      divider.position.set(this._laneX(boundary), 0.011, -trackWorldLength / 2);
      this.scene.add(divider);
      return divider;
    });

    this._addRaceLine(0, false);
    this._addRaceLine(TRACK_LENGTH, true);
    this._generateTrackObstacles();

    const startLanes = Array.from({ length: this.racerCount }, (_, i) =>
      Math.round(i * (TRACK_LANE_COUNT - 1) / Math.max(1, this.racerCount - 1))
    );
    for (let i = 0; i < this.racerCount; i++) {
      let group;
      let shadow;
      let rolling;
      if (i === 0) {
        group = this.shape.group;
        shadow = this.shapeShadow;
        rolling = this.shape;
      } else {
        group = buildMesh(this.rhombi);
        this._tintShape(group, RACER_COLORS[i % RACER_COLORS.length]);
        this.scene.add(group);
        shadow = this._makeBlobShadow(this.apothem * 1.15);
        this.scene.add(shadow);
        rolling = new RollingShape(this.rhombi, group);
      }
      const racer = {
        id: i,
        shape: rolling,
        shadow,
        lane: startLanes[i],
        row: 0,
        dodges: 0,
        // All racers line up on the same start line, then launch in short
        // waves. The gap lets the previous racer clear the full 3x3 safety
        // envelope before the next one begins moving.
        pendingGapMs: 0,
        finished: false,
        place: null,
        target: null,
        avoidDirection: 0,
        lastBlocked: null,
        stuckFrames: 0,
        finishLane: null,
      };
      rolling.onMoveComplete = () => { racer.pendingGapMs = this.moveGap; racer.target = null; };
      group.position.set(this._laneX(racer.lane), this.apothem, 0);
      group.quaternion.identity();
      rolling.phase = 'idle';
      shadow.position.set(group.position.x, 0.02, 0);
      this.trackRacers.push(racer);
    }
    this._camTarget.set(0, this.apothem, -CAMERA_LOOK_AHEAD_ROWS * this.forwardStep);
    this.setSpeed(this.speedName || 'normal');
  }

  _laneX(lane) {
    return (lane - (TRACK_LANE_COUNT - 1) / 2) * this.laneWidth;
  }

  _tintShape(group, hex) {
    const mesh = group.children[0];
    if (!mesh?.geometry?.attributes?.color) return;
    const base = new THREE.Color(hex);
    const attr = mesh.geometry.attributes.color.clone();
    mesh.geometry = mesh.geometry.clone();
    mesh.geometry.setAttribute('color', attr);
    for (let i = 0; i < attr.count; i++) {
      const variation = 0.78 + (i % 7) * 0.035;
      attr.setXYZ(i, base.r * variation, base.g * variation, base.b * variation);
    }
    attr.needsUpdate = true;
  }

  // Overwrites every one of the 26 faces (all vertices) to one flat color,
  // no per-vertex shading variation - agent mode 4 calls this on every
  // racer, including racer 0, before _setTriangleColor below re-tints just
  // the 8 triangular faces on top to mark robot type, so a racer's body
  // reads as a single solid color distinct from every other racer's.
  _setSolidColor(group, hex) {
    const mesh = group.children[0];
    if (!mesh?.geometry?.attributes?.color) return;
    const color = new THREE.Color(hex);
    const attr = mesh.geometry.attributes.color;
    for (let i = 0; i < attr.count; i++) attr.setXYZ(i, color.r, color.g, color.b);
    attr.needsUpdate = true;
  }

  // Overwrites just the 8 triangular faces' vertex colors, leaving whatever
  // is already on the 18 square faces (agent mode 4's solid body color, a
  // non-agent4 racer's body tint, or racer 0's untouched rainbow palette)
  // alone. Walks this.rhombi.faces in the same order buildMesh used to lay
  // out the color attribute, so each face's vertex count (3 for a triangle,
  // 6 for a square split into two tris) lines up with the right slice of
  // the attribute array.
  _setTriangleColor(group, hex) {
    const mesh = group.children[0];
    if (!mesh?.geometry?.attributes?.color) return;
    const color = new THREE.Color(hex);
    const attr = mesh.geometry.attributes.color;
    let vi = 0;
    for (const f of this.rhombi.faces) {
      const vertCount = f.idxs.length === 3 ? 3 : 6;
      if (f.type === 'triangle') {
        for (let k = 0; k < vertCount; k++) attr.setXYZ(vi + k, color.r, color.g, color.b);
      }
      vi += vertCount;
    }
    attr.needsUpdate = true;
  }

  // Racer 0's mesh group is built once and reused across every mode and
  // strategy switch (see _setupShape), so any per-triangle override applied
  // to it (agent mode 4's robot-type tint) needs to be explicitly undone
  // when leaving that mode, rather than the mesh being rebuilt fresh.
  _resetRacer0Colors() {
    const mesh = this.shape?.group?.children?.[0];
    if (!mesh?.geometry?.attributes?.color || !this._defaultRacer0Colors) return;
    mesh.geometry.attributes.color.array.set(this._defaultRacer0Colors);
    mesh.geometry.attributes.color.needsUpdate = true;
  }

  _addRaceLine(row, checker) {
    const width = this.laneWidth * TRACK_LANE_COUNT;
    const depth = this.forwardStep * 0.34;
    const canvas = document.createElement('canvas');
    canvas.width = 512;
    canvas.height = 32;
    const ctx = canvas.getContext('2d');
    const cells = 40;
    for (let i = 0; i < cells; i++) {
      ctx.fillStyle = checker && i % 2 ? '#15181f' : '#ffffff';
      ctx.fillRect((i * canvas.width) / cells, 0, canvas.width / cells + 1, canvas.height);
    }
    const mat = new THREE.MeshBasicMaterial({ map: new THREE.CanvasTexture(canvas) });
    const line = new THREE.Mesh(new THREE.PlaneGeometry(width, depth), mat);
    line.rotation.x = -Math.PI / 2;
    line.position.set(0, 0.035, -row * this.forwardStep);
    this.scene.add(line);
    if (!this.raceLines) this.raceLines = [];
    this.raceLines.push(line);
  }

  _teardownTrackMode() {
    this.scene.remove(this.ground);
    for (const d of this.trackDividers) this.scene.remove(d);
    for (const line of this.raceLines || []) this.scene.remove(line);
    this.raceLines = [];
    for (const { mesh, shadow } of this.obstacles) {
      this.scene.remove(mesh);
      this.scene.remove(shadow);
    }
    for (const racer of this.trackRacers.slice(1)) {
      this.scene.remove(racer.shape.group);
      this.scene.remove(racer.shadow);
    }
  }

  _generateTrackObstacles() {
    const obstacleHeight = 2 * this.apothem;
    for (
      let row = SAFE_START_ROWS;
      row < TRACK_LENGTH - SAFE_FINISH_ROWS;
      row += this.obstacleGapUnitRows * (2 + Math.floor(Math.random() * 2))
    ) {
      const occupied = new Set();
      const count = 1 + Math.floor(Math.random() * 2);
      for (let k = 0; k < count; k++) {
        const span = 1 + Math.floor(Math.random() * 4);
        const starts = TRACK_LANES.filter((lane) => lane + span <= TRACK_LANE_COUNT &&
          Array.from({ length: span }, (_, n) => lane + n).every((l) => !occupied.has(l)));
        if (!starts.length || occupied.size + span > TRACK_LANE_COUNT - 4) continue;
        const laneStart = starts[Math.floor(Math.random() * starts.length)];
        for (let n = 0; n < span; n++) occupied.add(laneStart + n);
        const width = this.laneWidth * 0.5 + (span - 1) * this.laneWidth;
        const depth = this.forwardStep * (0.28 + Math.random() * 0.24);
        const boxGeo = new THREE.BoxGeometry(width, obstacleHeight, depth);
        const base = OBSTACLE_COLORS[Math.floor(Math.random() * OBSTACLE_COLORS.length)];
        const color = new THREE.Color(base);
        color.multiplyScalar(0.9 + Math.random() * 0.2);
        const mat = new THREE.MeshStandardMaterial({ color, roughness: 0.45 });
        const mesh = new THREE.Mesh(boxGeo, mat);
        const laneCenter = laneStart + (span - 1) / 2;
        const z = -row * this.forwardStep;
        mesh.position.set(this._laneX(laneCenter), obstacleHeight / 2, z);
        this.scene.add(mesh);
        const shadow = this._makeBlobShadow(Math.max(width, depth) * 0.58);
        shadow.scale.set(width / Math.max(width, depth), depth / Math.max(width, depth), 1);
        shadow.position.set(mesh.position.x, 0.02, z);
        this.scene.add(shadow);
        this.obstacles.push({ laneStart, laneEnd: laneStart + span - 1, rowStart: row, rowEnd: row, mesh, shadow });
      }
    }
  }

  _isTrackBlocked(row, lane) {
    return this.obstacles.some((o) => row >= o.rowStart && row <= o.rowEnd && lane >= o.laneStart && lane <= o.laneEnd);
  }

  _racerOccupies(row, lane, except) {
    return this.trackRacers.some((r) => r !== except &&
      ((Math.abs(r.row - row) <= 1 && Math.abs(r.lane - lane) <= 1) ||
       (r.target && Math.abs(r.target.row - row) <= 1 && Math.abs(r.target.lane - lane) <= 1)));
  }

  _sideHasEscape(racer, sign) {
    for (let lane = racer.lane + sign; lane >= 0 && lane < TRACK_LANE_COUNT; lane += sign) {
      if (this._isTrackBlocked(racer.row, lane)) return -1;
      if (!this._isTrackBlocked(racer.row + 1, lane)) return Math.abs(lane - racer.lane);
    }
    return -1;
  }

  _assignFinishLane(racer) {
    if (racer.finishLane !== null) return racer.finishLane;
    const reserved = this.trackRacers
      .filter((other) => other !== racer && other.finishLane !== null)
      .map((other) => other.finishLane);
    const candidates = TRACK_LANES
      .filter((lane) => reserved.every((taken) => Math.abs(taken - lane) > 1))
      .sort((a, b) => Math.abs(a - racer.lane) - Math.abs(b - racer.lane));
    racer.finishLane = candidates[0] ?? racer.lane;
    return racer.finishLane;
  }

  _decideNextMoveTrack(racer) {
    if (racer.finished) return;
    if (racer.row >= TRACK_LENGTH) {
      racer.finished = true;
      racer.place = this.finishOrder.length + 1;
      this.finishOrder.push(racer.id);
      return;
    }
    if (racer.row >= TRACK_LENGTH - SAFE_FINISH_ROWS) {
      const finishLane = this._assignFinishLane(racer);
      if (racer.lane !== finishLane) {
        const sign = Math.sign(finishLane - racer.lane);
        const lane = racer.lane + sign;
        if (!this._isTrackBlocked(racer.row, lane) && !this._racerOccupies(racer.row, lane, racer)) {
          racer.target = { row: racer.row, lane };
          racer.lane = lane;
          racer.avoidDirection = sign;
          racer.stuckFrames = 0;
          racer.shape.startMove(sign < 0 ? LEFT : RIGHT);
        }
        return;
      }
    }
    const nextRow = racer.row + 1;
    if (!this._isTrackBlocked(nextRow, racer.lane) && !this._racerOccupies(nextRow, racer.lane, racer)) {
      racer.target = { row: nextRow, lane: racer.lane };
      racer.row = nextRow;
      racer.avoidDirection = 0;
      racer.lastBlocked = null;
      racer.stuckFrames = 0;
      racer.shape.startMove(FORWARD);
      return;
    }
    const obstacleAhead = this._isTrackBlocked(nextRow, racer.lane);
    if (!obstacleAhead) {
      const preferred = racer.id % 2 === 0 ? 1 : -1;
      const yieldDirections = racer.avoidDirection ? [racer.avoidDirection] : [preferred, -preferred];
      for (const sign of yieldDirections) {
        const lane = racer.lane + sign;
        if (lane < 0 || lane >= TRACK_LANE_COUNT) continue;
        if (this._isTrackBlocked(racer.row, lane) || this._racerOccupies(racer.row, lane, racer)) continue;
        racer.target = { row: racer.row, lane };
        racer.lane = lane;
        racer.avoidDirection = sign;
        racer.stuckFrames = 0;
        racer.shape.startMove(sign < 0 ? LEFT : RIGHT);
        return;
      }
      racer.stuckFrames += 1;
      return;
    }
    if (obstacleAhead && !racer.lastBlocked) {
      racer.lastBlocked = { row: nextRow, lane: racer.lane };
      const leftDistance = this._sideHasEscape(racer, -1);
      const rightDistance = this._sideHasEscape(racer, 1);
      if (leftDistance < 0) racer.avoidDirection = 1;
      else if (rightDistance < 0) racer.avoidDirection = -1;
      else racer.avoidDirection = leftDistance <= rightDistance ? -1 : 1;
    }
    const directions = racer.avoidDirection
      ? [racer.avoidDirection]
      : (Math.random() < 0.5 ? [-1, 1] : [1, -1]);
    for (const sign of directions) {
      const lane = racer.lane + sign;
      if (lane < 0 || lane >= TRACK_LANE_COUNT) continue;
      if (this._isTrackBlocked(racer.row, lane) || this._racerOccupies(racer.row, lane, racer)) continue;
      racer.target = { row: racer.row, lane };
      racer.lane = lane;
      racer.dodges += 1;
      racer.shape.startMove(sign < 0 ? LEFT : RIGHT);
      racer.stuckFrames = 0;
      return;
    }
    racer.stuckFrames += 1;
    // Preserve the selected side during short traffic delays. If that side
    // remains unavailable, deliberately re-plan once instead of reversing
    // every frame and oscillating in front of the same obstacle.
    if (racer.stuckFrames > 30) {
      const opposite = -racer.avoidDirection;
      if (opposite && this._sideHasEscape(racer, opposite) >= 0) {
        racer.avoidDirection = opposite;
      }
      racer.stuckFrames = 0;
    }
  }

  // ---------------------------------------------------------------------
  // Map mode: procedurally generated maze, start-to-goal, A* in auto mode.
  // ---------------------------------------------------------------------

  // Movement operates directly on the block grid (one room/passage/corner
  // block = one graph node), not on a further fine subdivision inside each
  // block. Each logical step crosses exactly one block via two chained
  // tumbles (matching the block's full MAZE_RATIO*cellSize width), so the
  // shape only ever comes to rest at a block's true center - a full block
  // half-width (2 edge-lengths) from every wall, comfortably clear of its
  // ~1.207 edge-length apothem. Flush, uniform walls are then always safe,
  // with no per-side inset or corner special-casing required.
  _setupMapMode() {
    if (this.cameraOrbit) {
      this.cameraOrbit.theta = 0;
      this.cameraOrbit.elevation = 1.02;
      this.cameraOrbit.radius = 190;
    }
    this._resetRacer0Colors(); // start from the pristine palette; agent mode 4 re-applies its tint below
    this.agentGoalKnown = false;
    this.agentTrail = null;
    const isAgent2 = this.mapStrategy === 'agent2';
    const isAgent3 = this.mapStrategy === 'agent3';
    const isAgent4 = this.mapStrategy === 'agent4';
    const isCompare = this.mapStrategy === 'compare';
    const usesLineMap = isAgent3 || isAgent4; // both build the cargo-lined goal LINE layout

    // One seeded RNG per reset, used for everything agent-4-random this run
    // (map layout, spawn positions, robot-type assignment, and every
    // movement tie-break in agent4.js) so the whole run is reproducible
    // from (agent4LastSeed, agent4MapSize, agent4TaskCount) alone. -1 picks
    // a fresh seed here and remembers it in agent4LastSeed so even a
    // "random" run can be saved and reproduced afterward.
    if (isAgent4) {
      this.agent4LastSeed = this.agent4Seed === -1 ? Math.floor(Math.random() * 2 ** 31) : this.agent4Seed;
      this.agent4Rng = agent4CreateRng(this.agent4LastSeed);
      // Post-completion "move B to the middle" bookkeeping - see
      // _agent4CheckLineForRecenter/_updateAgent4Recenter. Fresh per reset.
      this.agent4LinesResolved = new Set(); // groupIds already checked, no need to re-check
      this.agent4LinesRecentering = new Set(); // groupIds currently mid-recenter (blocks new arrivals there)
      this.agent4RecenterQueue = []; // in-flight { racer, path, groupId } jobs, one hop advanced per tick
      this.agent4LockedCells = new Set(); // "x,y" cells a blue recenter shift settled permanently - see _agent4QueueBlueRecenter
    }
    // Same idea as agent4Rng above, but for the comparison-experiment mode's
    // own map/goal layout - movement itself still isn't seeded (see
    // setCompareSeed), only what pickScatteredGoals/generateObstacleGrid
    // build below.
    if (isCompare) {
      this.compareLastSeed = this.compareSeed === -1 ? Math.floor(Math.random() * 2 ** 31) : this.compareSeed;
      this.compareRng = agent4CreateRng(this.compareLastSeed);
      // Fresh per reset - see _tick (tickCount/totalTickMs), _applyMapMove
      // (discoveredAt/completedAt), and agent2ChainYield/agent2ForceYield
      // (yieldCount) for where each field is filled in. tickCount only ever
      // advances while actually running AND not yet complete (see _tick) -
      // pausing doesn't count against it, and once every racer has reached
      // a goal the round count stops for good instead of idling upward
      // forever.
      this.compareStats = {
        discoveredAt: null, // tickCount's value the round a goal was first sensed
        completedAt: null, // tickCount's value the round every racer settled OR got marked stuck
        yieldCount: 0,
        tickCount: 0,
        totalTickMs: 0, // real (wall-clock) cost of every counted round, for totalTickMs/tickCount
        pendingYields: [], // this round's not-yet-recorded yield events - drained into a frame each tick, see _tick
        stuckRacerIds: [], // ids marked permanently unable to reach a goal - see compareCheckStuckRacers (mode B, no yielding)
      };
      // One entry per counted round (see _tick) - a full record of that
      // round's decisions, for saveCompareMap's trace export. Naturally
      // bounded the same way tickCount is: stops growing for good once
      // compareStats.completedAt is set.
      this.compareTrace = [];
    }

    // Agent mode 2 (and the comparison-experiment mode, which reuses agent2's
    // own goal-scattering, just with its own map size/seed) gets one goal per
    // racer, scattered across the map (the obstacle grid already guarantees
    // every open cell is one connected region, so any goal is reachable from
    // anywhere - no special placement constraint is needed beyond spreading
    // them out); agent modes 3 and 4 instead carve several separate
    // cargo-lined goal LINES into their own map; every other strategy keeps
    // the single shared goal nearest the map centre on the plain generated
    // obstacle field.
    let goalCells;
    if (usesLineMap) {
      // agent3 is driven by a target racer count (it partitions that total
      // into lines); agent4 is driven the other way around - the UI's task
      // count directly picks the number of lines, and racerCount for the
      // session is however many goals that produces, read back below.
      this.blockGrid = isAgent3
        ? agent3GenerateMap(MAP_SIZE, this.racerCount, Math.random)
        : agent4GenerateMap(this.agent4MapSize, this.agent4TaskCount, this.agent4Rng);
      this.mapGoals = this.blockGrid.goals;
      if (isAgent4) this.racerCount = this.mapGoals.length;
      goalCells = this.mapGoals.map((g) => ({ fx: g.bx, fy: g.by }));
      // The generated map can be larger than its nominal base size when
      // many/gapped goal lines need more room than that to fit - pull the
      // camera back proportionally so the whole thing stays in view.
      const nominalSize = isAgent3 ? MAP_SIZE : this.agent4MapSize;
      if (this.cameraOrbit) this.cameraOrbit.radius = 190 * (this.blockGrid.blocksX / nominalSize);
    } else if (isCompare) {
      this.blockGrid = generateObstacleGrid(this.compareMapSize, this.compareMapSize, this.compareRng, this.compareObstacleProbability, scaledMinComponents(this.compareMapSize));
      goalCells = pickScatteredGoals(this, this.blockGrid.openCells, this.racerCount, this.compareRng);
      this.mapGoals = goalCells.map((c) => ({ bx: c.fx, by: c.fy }));
      if (this.cameraOrbit) this.cameraOrbit.radius = 190 * (this.blockGrid.blocksX / this.compareMapSize);
    } else {
      this.blockGrid = generateObstacleGrid(MAP_SIZE, MAP_SIZE, Math.random);
      if (isAgent2) {
        goalCells = pickScatteredGoals(this, this.blockGrid.openCells, this.racerCount);
      } else {
        const center = { fx: (this.blockGrid.blocksX - 1) / 2, fy: (this.blockGrid.blocksY - 1) / 2 };
        goalCells = [[...this.blockGrid.openCells].sort((a, b) =>
          (Math.abs(a.fx - center.fx) + Math.abs(a.fy - center.fy)) -
          (Math.abs(b.fx - center.fx) + Math.abs(b.fy - center.fy))
        )[0]];
      }
      this.mapGoals = goalCells.map((c) => ({ bx: c.fx, by: c.fy }));
    }
    this.mapGoal = this.mapGoals[0];
    this.mapCargo = usesLineMap ? this.blockGrid.cargo : [];
    this.mapPlatforms = usesLineMap ? this.blockGrid.platforms : [];
    // Agent modes 3 and 4's one-time, purely cosmetic finish celebration:
    // once every racer has reached a goal, every completed line welds
    // itself into one rigid body (a connector between each adjacent pair)
    // and rolls together one cell toward its own open/entrance side,
    // dragging each line's cargo out of its nook along with it. Shared
    // between the two modes - see _startAgent3Celebration.
    this._agent3CelebrationStarted = false;
    this._agent3Connectors = [];
    this._agent3CargoTweens = [];

    const { blocksX, blocksY, openCells, obstacleComponents } = this.blockGrid;

    const starts = [];
    for (let i = 0; i < this.racerCount; i++) {
      let best = null;
      let bestScore = -Infinity;
      let fallback = null;
      let fallbackScore = -Infinity;
      for (const cell of openCells) {
        if (goalCells.some((g) => g.fx === cell.fx && g.fy === cell.fy)) continue;
        if (starts.some((start) => cell.fx === start.fx && cell.fy === start.fy)) continue; // never reuse an exact start cell
        const distances = goalCells.map((g) => Math.abs(cell.fx - g.fx) + Math.abs(cell.fy - g.fy));
        for (const start of starts) distances.push(Math.abs(cell.fx - start.fx) + Math.abs(cell.fy - start.fy));
        const score = Math.min(...distances);
        if (score > fallbackScore) { fallbackScore = score; fallback = cell; }
        if (starts.some((start) => Math.abs(cell.fx - start.fx) + Math.abs(cell.fy - start.fy) <= 1)) continue;
        if (score > bestScore) { bestScore = score; best = cell; }
      }
      // `best` keeps every start at least 2 cells from any other and from
      // every goal, same as before; `fallback` (farthest available cell,
      // spacing preference dropped) only ever gets used on a map too tight
      // for `racerCount` starts to all keep that spacing - e.g. compare
      // mode's own (independently configurable, possibly small) map size
      // combined with a racerCount inherited from a much roomier previous
      // mode - so this degrades gracefully there instead of crashing.
      const chosen = best || fallback;
      starts.push({ fx: chosen.fx, fy: chosen.fy });
    }

    // Agent modes 2, 3, and 4's shared exploration state (visited + pooled
    // vision) lives in their own module alongside the whole mode's movement
    // AI - js/agent2.js, js/agent3.js, and js/agent4.js respectively, each
    // in its own game.agentNVisited/agentNSensed fields so no two modes ever
    // share or clobber each other's memory.
    if (isAgent2) agent2SetupState(this, starts);
    if (isAgent3) agent3SetupState(this, starts);
    if (isAgent4) agent4SetupState(this, starts);
    if (isCompare) compareSetupState(this, starts);

    const cellSize = this.forwardStep;
    const blockStep = MAZE_RATIO * cellSize; // world distance between adjacent block centers
    this._mapWorldX = (bx) => (bx - (blocksX - 1) / 2) * blockStep;
    this._mapWorldZ = (by) => (by - (blocksY - 1) / 2) * blockStep;

    const minX = this._mapWorldX(0) - blockStep / 2;
    const maxX = this._mapWorldX(blocksX - 1) + blockStep / 2;
    const minZ = this._mapWorldZ(0) - blockStep / 2;
    const maxZ = this._mapWorldZ(blocksY - 1) + blockStep / 2;

    const groundGeo = new THREE.PlaneGeometry(maxX - minX, maxZ - minZ);
    let groundMat;
    if (usesLineMap || isCompare) {
      // Agent modes 3 and 4's "explored map" highlight is painted directly
      // onto the ground's own texture (one canvas cell per block cell)
      // rather than a second overlapping mesh at a slightly different height -
      // two near-coplanar transparent surfaces fighting over draw order as
      // the camera moves is exactly what caused it to flicker, and z-fixing
      // it with a bigger offset would just be papering over the same
      // structural problem. A single surface can't fight itself. Compare
      // mode reuses the exact same canvas (see _markMapExplored, called from
      // agent2Sense below) - it has no goal LINES of its own, just the same
      // "light up ground the shared pool has actually sensed" need.
      const px = 6; // canvas pixels per block cell - plenty crisp, tiny texture
      const canvas = document.createElement('canvas');
      canvas.width = blocksX * px;
      canvas.height = blocksY * px;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#a3aab8';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      const texture = new THREE.CanvasTexture(canvas);
      texture.magFilter = THREE.NearestFilter;
      texture.minFilter = THREE.NearestFilter;
      this._mapExploredCtx = ctx;
      this._mapExploredTexture = texture;
      this._mapExploredPx = px;
      groundMat = new THREE.MeshStandardMaterial({ map: texture, roughness: 0.95 });
    } else {
      this._mapExploredCtx = null;
      groundMat = new THREE.MeshStandardMaterial({ color: 0xa3aab8, roughness: 0.95 });
    }
    const ground = new THREE.Mesh(groundGeo, groundMat);
    ground.rotation.x = -Math.PI / 2;
    ground.position.set((minX + maxX) / 2, 0, (minZ + maxZ) / 2);
    this.scene.add(ground);
    this.mapGround = ground;

    this.mapWalls = [];
    const wallHeight = 2 * this.apothem;
    const wallThickness = cellSize * 0.15;
    const wallPalette = [0x747b8e, 0x7f788c, 0x6f7f82, 0x85796f];
    obstacleComponents.forEach((component, componentIndex) => {
      const cells = new Set(component.map((p) => `${p.x},${p.y}`));
      const mat = new THREE.MeshStandardMaterial({
        color: wallPalette[componentIndex % wallPalette.length],
        roughness: 0.86,
      });
      for (const cell of component) {
        const cx = this._mapWorldX(cell.x);
        const cz = this._mapWorldZ(cell.y);
        for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
          if (cells.has(`${cell.x + dx},${cell.y + dy}`)) continue;
          const geo = dx
            ? new THREE.BoxGeometry(wallThickness, wallHeight, blockStep + wallThickness)
            : new THREE.BoxGeometry(blockStep + wallThickness, wallHeight, wallThickness);
          const wall = new THREE.Mesh(geo, mat);
          wall.position.set(cx + dx * blockStep / 2, wallHeight / 2, cz + dy * blockStep / 2);
          this.scene.add(wall);
          this.mapWalls.push(wall);
        }
      }
    });

    // Agent mode 3's cargo crates: one type per goal line, rendered smaller
    // and separately from the generic wall boxes above so they read as
    // distinct set-dressing rather than more maze wall. Positioned flush
    // against the edge of their own cell nearest the goal, rather than at
    // their cell's centre, so they read as leaning right up against the
    // goal line instead of floating in the middle of their own square.
    const cargoEdge = blockStep * 0.5; // a true cube, clearly smaller than a full cell
    const cargoCellGap = blockStep / 2 - cargoEdge / 2; // its own cell's edge-to-crate clearance
    this.mapCargoMeshes = [];
    if (this.mapCargo.length) {
      const cargoGeo = new THREE.BoxGeometry(cargoEdge, cargoEdge, cargoEdge);
      const cargoPalette = [0xdba13c, 0x4f8fd9];
      const cargoMats = cargoPalette.map((color) => new THREE.MeshStandardMaterial({ color, roughness: 0.55 }));
      for (const c of this.mapCargo) {
        const mesh = new THREE.Mesh(cargoGeo, cargoMats[c.kind % cargoMats.length]);
        const px = c.bx - c.goalBx; // unit vector from the goal toward the cargo cell
        const py = c.by - c.goalBy;
        mesh.position.set(
          this._mapWorldX(c.bx) - px * cargoCellGap,
          cargoEdge / 2,
          this._mapWorldZ(c.by) - py * cargoCellGap
        );
        this.scene.add(mesh);
        this.mapCargoMeshes.push(mesh);
      }
    }

    // Agent mode 3's blue-line "platforms": the entrance side of a blue
    // line is a solid block instead of open approach ground (real
    // blockGrid state - see agent3.js's carveCargoAndEmptySide - so it
    // blocks movement identically to a wall with no extra collision code
    // needed; this only shapes how it's DRAWN). One merged strip per line
    // rather than one box per cell, styled like the generic walls above,
    // with three trims relative to the raw per-cell footprint:
    // - shorter by 0.2x the cargo edge length, so it reads slightly lower
    //   than a full wall;
    // - pulled back on the goal-facing side only (the far side keeps its
    //   original outer edge) far enough to clear a blue line's finish-
    //   celebration flick - 0.75 of a cell out, plus the shape's own
    //   apothem for clearance - since that move now reaches noticeably
    //   further than it used to and would otherwise visibly clip in;
    // - inset from both ends of the line by the same gap a crate keeps
    //   from its own cell's edge, rather than running flush to the line's
    //   full length.
    const platformHeight = wallHeight - 0.2 * cargoEdge;
    this._agent3CargoEdge = cargoEdge;
    this._agent3PlatformTopY = platformHeight;
    this.mapPlatformMeshes = [];
    if (this.mapPlatforms.length) {
      // A bright mint-green landing pad rather than reused generic wall
      // stone, so it visibly reads as a purpose-built platform instead of
      // more maze wall.
      const platformMat = new THREE.MeshStandardMaterial({ color: 0x7bed9f, roughness: 0.6 });
      const nearFace = 0.75 * blockStep + this.apothem * 1.15;
      // Runs two cells deep now (see agent3.js's carveCargoAndEmptySide) -
      // the far face is pushed out by one more full block cell to cover it.
      const farFace = 1.49 * blockStep + blockStep;
      const acrossWidth = farFace - nearFace;
      const acrossCenter = (nearFace + farFace) / 2;

      const byLine = new Map();
      for (const p of this.mapPlatforms) {
        if (!byLine.has(p.groupId)) byLine.set(p.groupId, []);
        byLine.get(p.groupId).push(p);
      }
      for (const cells of byLine.values()) {
        const goal = this.mapGoals.find((g) => g.groupId === cells[0].groupId);
        const { dx: odx, dy: ody } = goal.openDir;
        // The line's own run axis is always perpendicular to its openDir -
        // read orientation off that rather than off the platform cells
        // themselves, since those now span two depth rows/columns (near and
        // far) and no longer all share one shared bx/by.
        const horizontal = odx === 0; // strip runs along bx
        const coords = cells.map((c) => (horizontal ? c.bx : c.by)).sort((a, b) => a - b);
        const along = (coords[coords.length - 1] - coords[0] + 1) * blockStep - 2 * cargoCellGap;
        const midCoord = (coords[0] + coords[coords.length - 1]) / 2;
        const geo = horizontal
          ? new THREE.BoxGeometry(along, platformHeight, acrossWidth)
          : new THREE.BoxGeometry(acrossWidth, platformHeight, along);
        const mesh = new THREE.Mesh(geo, platformMat);
        if (horizontal) {
          mesh.position.set(this._mapWorldX(midCoord), platformHeight / 2, this._mapWorldZ(goal.by) + ody * acrossCenter);
        } else {
          mesh.position.set(this._mapWorldX(goal.bx) + odx * acrossCenter, platformHeight / 2, this._mapWorldZ(midCoord));
        }
        this.scene.add(mesh);
        this.mapPlatformMeshes.push(mesh);
      }
    }

    const goalGeo = new THREE.CircleGeometry(cellSize * 0.32, 24);
    // In agent2 nobody owns a goal yet at setup time - ownership only exists
    // once a racer actually stumbles onto one, so every marker starts neutral
    // and gets re-tinted to its claimant's colour at that moment.
    this.mapGoalMarkers = this.mapGoals.map((goal) => {
      const marker = new THREE.Mesh(goalGeo, new THREE.MeshBasicMaterial({ color: 0x35b88a }));
      marker.rotation.x = -Math.PI / 2;
      marker.position.set(this._mapWorldX(goal.bx), 0.03, this._mapWorldZ(goal.by));
      this.scene.add(marker);
      return marker;
    });

    // Agent mode 4 introduces two robot types, told apart by their 8
    // triangular faces only - white for type A, black for type B - laid on
    // top of whatever the square faces are already colored (a racer's body
    // tint, or racer 0's untouched rainbow palette). Exactly one type-B
    // robot per goal line, the rest type A; which specific racers land on B
    // is a random, otherwise-meaningless placeholder assignment for now -
    // the real assignment rule (and any behavioral difference between the
    // two types) is still open. Purely cosmetic: routing below treats every
    // racer identically regardless of type.
    let agent4RobotTypes = null;
    if (isAgent4) {
      const lineCount = new Set(this.mapGoals.map((g) => g.groupId)).size;
      agent4RobotTypes = Array.from({ length: this.racerCount }, (_, i) => (i < lineCount ? 'B' : 'A'));
      for (let i = agent4RobotTypes.length - 1; i > 0; i--) {
        const j = Math.floor(this.agent4Rng() * (i + 1));
        [agent4RobotTypes[i], agent4RobotTypes[j]] = [agent4RobotTypes[j], agent4RobotTypes[i]];
      }
    }

    this.mapRacers = [];
    for (let i = 0; i < this.racerCount; i++) {
      let group, shadow, rolling;
      if (i === 0) {
        group = this.shape.group;
        shadow = this.shapeShadow;
        rolling = this.shape;
      } else {
        group = buildMesh(this.rhombi);
        if (!isAgent4 && !isCompare) this._tintShape(group, RACER_COLORS[i % RACER_COLORS.length]);
        this.scene.add(group);
        shadow = this._makeBlobShadow(this.apothem * 1.15);
        this.scene.add(shadow);
        rolling = new RollingShape(this.rhombi, group);
      }
      const robotType = isAgent4 ? agent4RobotTypes[i] : null;
      if (isAgent4 || isCompare) {
        // Every racer's body (all 26 faces) gets one flat, solid color - a
        // fixed, per-id color (default or user-picked, see
        // agent4ColorPalette/_agent4ColorFor - shared between agent4 and
        // compare, since it's keyed purely by index, not by mode), not
        // recomputed from the current racerCount, so an id's color stays put
        // across resets even as the racer count changes around it. Agent
        // mode 4 additionally layers its type-A/B triangle tint on top of
        // this - compare mode has no robot types, so it's left alone.
        this._setSolidColor(group, this._agent4ColorFor(i));
        if (isAgent4) this._setTriangleColor(group, robotType === 'A' ? 0xffffff : 0x111111);
      }
      const start = starts[i];
      const pathColor = new THREE.Color(this._pathColorHex(i));
      const pathDots = new THREE.InstancedMesh(
        new THREE.CircleGeometry(cellSize * 0.16, 14),
        new THREE.MeshBasicMaterial({ color: pathColor, transparent: true, opacity: 0.96, depthWrite: false }),
        blocksX * blocksY
      );
      const pathGlow = new THREE.InstancedMesh(
        new THREE.CircleGeometry(cellSize * 0.27, 16),
        new THREE.MeshBasicMaterial({ color: pathColor, transparent: true, opacity: 0.24, depthWrite: false }),
        blocksX * blocksY
      );
      pathDots.count = 0;
      pathGlow.count = 0;
      pathDots.frustumCulled = false;
      pathGlow.frustumCulled = false;
      pathDots.renderOrder = 2;
      pathGlow.renderOrder = 1;
      this.scene.add(pathGlow);
      this.scene.add(pathDots);
      const racer = {
        id: i,
        shape: rolling,
        shadow,
        bx: start.fx,
        by: start.fy,
        path: null,
        pathIndex: 0,
        pendingDir: null,
        pendingGapMs: 0,
        blockedAttempts: 0,
        previousCell: null,
        avoidCell: null,
        avoidSteps: 0,
        steps: 0,
        status: 'solving',
        visitCounts: new Map([[`${start.fx},${start.fy}`, 1]]),
        trail: [{ fx: start.fx, fy: start.fy }],
        assignedGoal: (isAgent2 || isAgent3 || isAgent4 || isCompare) ? null : this.mapGoal,
        claimedGoal: null,
        robotType,
        pathColor,
        pathDots,
        pathGlow,
      };
      rolling.onMoveComplete = () => { racer.pendingGapMs = this.moveGap; };
      group.position.set(this._mapWorldX(racer.bx), this.apothem, this._mapWorldZ(racer.by));
      group.quaternion.identity();
      rolling.phase = 'idle';
      shadow.position.set(group.position.x, 0.02, group.position.z);
      this.mapRacers.push(racer);
    }
    this._camTarget.set(0, this.apothem, 0);
    this.setSpeed(this.speedName || 'normal');

    if (isAgent4 || isCompare) {
      // Snapshotted once here, right after every racer's starting cell and
      // type are set - saveAgent4Map/saveCompareMap's image reads this
      // instead of the live racer positions, so it always shows the map's
      // ORIGINAL layout, not wherever everyone has since wandered/settled to.
      const snapshot = this.mapRacers.map((r) => ({ bx: r.bx, by: r.by, id: r.id, robotType: r.robotType }));
      if (isAgent4) this.agent4InitialSnapshot = snapshot;
      else {
        this.compareInitialSnapshot = snapshot;
        this._compareRecordInitialFrame();
      }
      // A freshly (re)generated map starts paused in both modes - map
      // size/seed/task count/routing choice are all easy to change right up
      // until the moment someone's actually ready to watch it run, and a
      // auto-running simulation makes the map/spawn layout harder to inspect
      // first.
      this.running = false;
    }
  }

  _teardownMapMode() {
    this.scene.remove(this.mapGround);
    for (const wall of this.mapWalls) this.scene.remove(wall);
    this.mapWalls = [];
    for (const marker of this.mapGoalMarkers || []) this.scene.remove(marker);
    this.mapGoalMarkers = [];
    for (const mesh of this.mapCargoMeshes || []) this.scene.remove(mesh);
    this.mapCargoMeshes = [];
    for (const mesh of this.mapPlatformMeshes || []) this.scene.remove(mesh);
    this.mapPlatformMeshes = [];
    if (this._mapExploredTexture) {
      this._mapExploredTexture.dispose();
      this._mapExploredTexture = null;
      this._mapExploredCtx = null;
    }
    for (const c of this._agent3Connectors || []) {
      this.scene.remove(c.mesh);
      c.mesh.geometry.dispose();
      c.mesh.material.dispose();
    }
    this._agent3Connectors = [];
    this._agent3CargoTweens = [];
    for (const racer of (this.mapRacers || [])) {
      this.scene.remove(racer.pathDots);
      this.scene.remove(racer.pathGlow);
      racer.pathDots?.geometry.dispose();
      racer.pathDots?.material.dispose();
      racer.pathGlow?.geometry.dispose();
      racer.pathGlow?.material.dispose();
      if (racer.id > 0) {
        this.scene.remove(racer.shape.group);
        this.scene.remove(racer.shadow);
      }
    }
    this.mapRacers = [];
  }

  _decideNextMoveMap(racer) {
    if (racer.status !== 'solving') return;
    // compareStuck (mode B only - see compareCheckStuckRacers) means this
    // racer has been PROVEN unable to ever reach a goal, not just having a
    // hard time right now. Without this it keeps calling back into
    // compareChooseMove every tick forever, and once every cell it could
    // possibly reach has already been visited and sensed, agent2ExploreStep
    // has nothing left to prefer - it just bounces randomly between
    // whichever handful of cells are left in its sealed-off pocket, which
    // looks like aimless circling, not exploring, because there is nothing
    // left TO explore. Settling in place once the verdict is final is more
    // honest than pretending it's still searching.
    if (racer.compareStuck) return;

    let next;
    if (this.mapStrategy === 'explore') {
      next = this._chooseExplorationMove(racer);
    } else if (this.mapStrategy === 'agent') {
      next = this.agentGoalKnown ? this._chooseDiscoveredPathMove(racer) : this._chooseAgentExploreMove(racer);
    } else if (this.mapStrategy === 'agent2' || this.mapStrategy === 'agent3' || this.mapStrategy === 'agent4' || this.mapStrategy === 'compare') {
      if (this.mapStrategy === 'agent2') next = agent2ChooseMove(this, racer);
      else if (this.mapStrategy === 'agent3') next = agent3ChooseMove(this, racer);
      else if (this.mapStrategy === 'agent4') next = agent4ChooseMove(this, racer);
      else next = compareChooseMove(this, racer);
      // Count consecutive rounds this racer couldn't move; a long streak means
      // it's wedged in a jam the yield/chain-yield logic can't rotate out of.
      // agent2/3/4ChooseMove (and compareChooseMove, which delegates to
      // agent2's) watch this and break the deadlock with a scatter.
      if (!next) { racer.idleTicks = (racer.idleTicks || 0) + 1; return; }
    } else {
      next = this._choosePathMove(racer);
    }
    if (!next) return;
    this._applyMapMove(racer, next);
  }

  _applyMapMove(racer, next) {
    racer.idleTicks = 0; // it moved this round - not stuck
    // A temporary "avoid this cell" exclusion (used to force a real detour
    // around an obstacle A* would otherwise route straight back through)
    // counts down on every successful step the racer actually takes, not
    // just steps taken while following the specific route that set it - a
    // racer that falls back to blind exploring for a while (because
    // excluding the cell left no known route at all) still needs the
    // exclusion to expire, or it can never be retried and the racer is
    // stuck for good.
    if (racer.avoidSteps > 0) {
      racer.avoidSteps -= 1;
      if (!racer.avoidSteps) racer.avoidCell = null;
    }
    const dx = next.fx - racer.bx;
    const dy = next.fy - racer.by;
    const dir = dx === 1 ? RIGHT : dx === -1 ? LEFT : dy === 1 ? BACKWARD : FORWARD;
    racer.previousCell = { bx: racer.bx, by: racer.by };
    racer.bx = next.fx;
    racer.by = next.fy;
    racer.steps += 1;
    racer.visitCounts.set(`${racer.bx},${racer.by}`, (racer.visitCounts.get(`${racer.bx},${racer.by}`) || 0) + 1);
    if (this.mapStrategy === 'agent') racer.trail.push({ fx: racer.bx, fy: racer.by });
    racer.shape.startMove(dir);
    racer.pendingDir = dir;

    if (this.mapStrategy === 'agent2' || this.mapStrategy === 'agent3' || this.mapStrategy === 'agent4' || this.mapStrategy === 'compare') {
      // Mark the arrived cell as covered ground in the shared record and sense
      // from the new spot. If it's a goal, the racer has found one - it stops
      // right there. Compare mode delegates wholesale to agent2's own
      // state (compareSetupState just calls agent2SetupState directly - see
      // compare.js), so it reuses agent2Visited here too rather than keeping
      // a separate (and redundant) copy - but sensing goes through
      // compareSense, not agent2Sense directly, since compare mode A keeps
      // each racer's view private until a goal is actually reached (see
      // compare.js) while B/C/D still pool it like agent2 always has.
      const visited = (this.mapStrategy === 'agent2' || this.mapStrategy === 'compare') ? this.agent2Visited
        : this.mapStrategy === 'agent3' ? this.agent3Visited
        : this.agent4Visited;
      visited.add(`${racer.bx},${racer.by}`);
      if (this.mapStrategy === 'agent2') agent2Sense(this, racer);
      else if (this.mapStrategy === 'compare') compareSense(this, racer);
      else if (this.mapStrategy === 'agent3') agent3Sense(this, racer);
      else agent4Sense(this, racer);
      // compareStats only exists in compare mode - every check here is a
      // no-op for every other strategy. compareAnyGoalSensed checks both the
      // shared pool and (mode A, pre-unlock) each racer's own private view,
      // so "发现目标轮数" reflects the first time ANYONE became aware of a
      // goal, not just the first time that awareness was shared.
      if (this.compareStats && this.compareStats.discoveredAt === null &&
          compareAnyGoalSensed(this)) {
        this.compareStats.discoveredAt = this.compareStats.tickCount;
      }
      if (this._isMapGoal(racer.bx, racer.by)) {
        racer.status = 'reached';
        // Mode A's shared-vision unlock has to fire right here, the instant
        // a racer actually settles on a goal - see compareUnlockSharedVision's
        // own comment for why waiting for compareChooseMove to get around to
        // it (the only place this used to run) could lag the real arrival by
        // several rounds. No-op for every mode/strategy but compare mode A.
        if (this.mapStrategy === 'compare') {
          compareUnlockSharedVision(this);
          // Mode B only (no-op elsewhere) - a fresh 'reached' racer is the
          // only thing that can newly seal off a route in that mode (walls
          // never change), so this is the one moment worth re-checking every
          // still-solving racer's actual reachability - see
          // compareCheckStuckRacers's own comment for why that's an exact
          // flood-fill rather than a guess based on how long something's
          // been idle.
          compareCheckStuckRacers(this);
          // Mode C only (no-op elsewhere) - records this cell as visited for
          // compareUpdateClusterSettle's "head for genuinely fresh ground"
          // targeting. Fires for every arrival on a goal, not just a
          // racer's first one, so a later cluster-repositioning move lands
          // here too, the same way.
          compareMarkGoalVisited(this, racer);
        }
        this._updateMapPathDots(racer, null); // stopped - clear its A* line
        const gi = this.mapGoals.findIndex((g) => g.bx === racer.bx && g.by === racer.by);
        if (gi >= 0) this.mapGoalMarkers[gi].material.color.setHex(RACER_COLORS[racer.id % RACER_COLORS.length]);
        // Every arrival at a goal can potentially be the one that completes
        // its line - re-check that line each time (a cheap no-op once
        // agent4LinesResolved already has it). This also fires for the
        // recenter sequence's OWN _applyMapMove calls (the chain-shift, and
        // B's final step into the center), which is fine - they're already
        // marked resolved by then, so the check just returns immediately.
        if (this.mapStrategy === 'agent4' && gi >= 0) this._agent4CheckLineForRecenter(this.mapGoals[gi].groupId);
        if (this.compareStats && this.compareStats.completedAt === null &&
            this.mapRacers.every((r) => r.status === 'reached')) {
          this.compareStats.completedAt = this.compareStats.tickCount;
        }
      }
      return;
    }

    if (racer.bx === racer.assignedGoal.bx && racer.by === racer.assignedGoal.by) {
      racer.status = 'reached';
      this._updateMapPathDots(racer, null);
      if (this.mapStrategy === 'agent' && !this.agentGoalKnown) {
        // This racer is the first to stumble onto the goal by blind
        // exploration - its exact traveled route becomes the shared
        // knowledge every other still-searching racer latches onto.
        this.agentGoalKnown = true;
        this.agentTrail = racer.trail.slice();
      }
    }
  }

  _isMapGoal(x, y) {
    return this.mapGoals.some((g) => g.bx === x && g.by === y);
  }

  // Brightens one cell of the agent-3 "explored map" highlight the first
  // time it enters anyone's shared vision, by painting directly onto the
  // ground's own texture rather than adding a second overlapping surface -
  // a single ground mesh can't z-fight with itself, and a canvas fillRect
  // per newly-seen cell is cheap (this only ever runs once per cell, ever).
  _markMapExplored(x, y) {
    if (!this._mapExploredCtx) return;
    const px = this._mapExploredPx;
    this._mapExploredCtx.fillStyle = '#eef3f9';
    this._mapExploredCtx.fillRect(x * px, y * px, px, px);
    this._mapExploredTexture.needsUpdate = true;
  }

  // Per-frame upkeep for agent mode 3's finish celebration: fires it once
  // every racer has reached a goal AND fully settled (not just logically
  // 'reached' - still mid-tumble into that very cell would visibly cut the
  // arrival animation short), then keeps each connector tracking its pair's
  // live positions and rides each dragged crate along with its racer.
  _updateAgent3Celebration(dt) {
    if (!this._agent3CelebrationStarted) {
      const allSettled = this.mapRacers.length &&
        this.mapRacers.every((r) => r.status === 'reached' && !r.shape.isBusy() && !r.pendingDir);
      if (allSettled) this._startAgent3Celebration();
      return;
    }
    for (const c of this._agent3Connectors) {
      const a = c.racerA.shape.group.position;
      const b = c.racerB.shape.group.position;
      c.mesh.position.set((a.x + b.x) / 2, this.apothem, (a.z + b.z) / 2);
    }
    // A blue line's move is three tumbles (0.75 of a block cell) total, and
    // RollingShape.startMove only ever plays 2 or 1 at a time - so once a
    // blue racer's initial two-tumble startMove has fully settled, fire the
    // one remaining tumble to finish the move. This runs before the tween
    // loop below in the same frame, so a tween never sees a gap tick where
    // the racer looks idle between the two calls.
    for (const racer of this.mapRacers) {
      if (racer._agent3ExtraTumbleDir && !racer.shape.isBusy()) {
        const dir = racer._agent3ExtraTumbleDir;
        racer._agent3ExtraTumbleDir = null;
        racer.shape.startMove(dir, 1);
      }
    }
    // Three behaviours, keyed by tw.mode/tw.phase:
    // - 'drag' (yellow, kind 0): stays flat on the ground, sliding along
    //   with the racer's horizontal position only - never leaves the floor.
    // - 'swing' (blue, kind 1, while the racer is still rolling): rigidly
    //   attached to the racer's centre by an imagined rod, so as the
    //   racer's own orientation tumbles the crate swings around the
    //   racer's CURRENT position with it.
    // - 'drop' (blue, kind 1, once the racer has fully stopped): the rod
    //   lets go and the crate free-falls onto its platform, corner-first,
    //   then topples over to rest flat - see _startAgent3CargoDrop.
    if (this._agent3CargoTweens.length) {
      this._agent3CargoTweens = this._agent3CargoTweens.filter((tw) => {
        const shape = tw.racer.shape;
        if (tw.mode === 'swing') {
          if (shape.isBusy() || tw.racer._agent3ExtraTumbleDir || tw.racer.pendingDir) {
            const qt = shape.group.quaternion;
            const worldOffset = tw.localOffset.clone().applyQuaternion(qt);
            tw.mesh.position.copy(shape.group.position).add(worldOffset);
            tw.mesh.quaternion.copy(qt).multiply(tw.q0Inv);
            return true;
          }
          // The rolling is done - hand off to the drop-and-tip animation
          // instead of just freezing the rod attachment in place.
          this._startAgent3CargoDrop(tw);
          return this._advanceAgent3CargoDrop(tw, dt);
        }
        if (tw.mode === 'drop') return this._advanceAgent3CargoDrop(tw, dt);
        const p = shape.group.position;
        tw.mesh.position.set(p.x + tw.offsetX, tw.restY, p.z + tw.offsetZ);
        return shape.isBusy() || tw.racer.pendingDir;
      });
    }
  }

  // Converts an in-flight 'swing' tween into a 'drop' one. A blue racer's
  // celebration move is 3 tumbles - 45 degrees each - so the rod releases
  // the crate exactly mid-roll, tilted 135 degrees off its original resting
  // face: balanced on the one real edge between that original bottom face
  // and the next face around, already the lowest point on the crate. There
  // is nothing to invent here - the crate just keeps rolling the same way
  // it already was, the remaining 45 degrees to the next flat face (which
  // is the ORIGINAL TOP face, now facing down), pivoting on that same edge.
  // Two phases:
  // - 'fall': the tiny straight drop (orientation unchanged) across
  //   whatever gap the rod left before that edge actually reaches the
  //   platform.
  // - 'tip': a pure rotation about that edge - now genuinely fixed, in
  //   both position and axis - for the remaining 45 degrees down to flat.
  _startAgent3CargoDrop(tw) {
    tw.mode = 'drop';
    tw.dropPhase = 'fall';
    tw.dropElapsed = 0;
    const q0 = tw.mesh.quaternion.clone();
    const pos0 = tw.mesh.position.clone();
    tw.q0 = q0;

    // The crate's own roll axis and how far it has already turned, read
    // straight off its actual current orientation rather than assumed from
    // travel direction - robust to whichever way it happens to be rolling.
    const angle0 = 2 * Math.acos(Math.min(1, Math.max(-1, q0.w)));
    const s = Math.sqrt(Math.max(1 - q0.w * q0.w, 1e-12));
    const axis = s > 1e-6
      ? new THREE.Vector3(q0.x, q0.y, q0.z).multiplyScalar(1 / s)
      : new THREE.Vector3(-tw.dirZ, 0, tw.dirX);
    tw.axis = axis;
    tw.angle0 = angle0;

    // Of the crate's 8 corners, the lowest one right now (given q0) sits on
    // the real contact edge - the edge itself runs parallel to the roll
    // axis, so this one corner plus the axis fully pins the pivot line down.
    const h = this._agent3CargoEdge / 2;
    let lowestLocal = null;
    let lowestY = Infinity;
    for (const sx of [-1, 1]) for (const sy of [-1, 1]) for (const sz of [-1, 1]) {
      const local = new THREE.Vector3(sx * h, sy * h, sz * h);
      const y = local.clone().applyQuaternion(q0).y;
      if (y < lowestY) { lowestY = y; lowestLocal = local; }
    }
    const cornerOffsetWorld = lowestLocal.clone().applyQuaternion(q0);
    const platformTopY = this._agent3PlatformTopY;
    const gap = Math.max(0, pos0.y + cornerOffsetWorld.y - platformTopY);

    tw.fallStart = pos0;
    tw.fallEndPos = new THREE.Vector3(pos0.x, pos0.y - gap, pos0.z);
    // Fixed for the rest of the animation: the exact point the contact
    // corner sits at once the fall phase closes the gap.
    tw.pivot = new THREE.Vector3(
      tw.fallEndPos.x + cornerOffsetWorld.x, platformTopY, tw.fallEndPos.z + cornerOffsetWorld.z
    );
    // Centre's offset from that pivot, in world space, at the moment the
    // tip phase begins (angle0, before any further rotation is applied).
    tw.centerOffset0 = tw.fallEndPos.clone().sub(tw.pivot);
  }

  // Advances one crate's fall-then-tip. Returns true while the tween
  // should keep being updated, false once it has settled flat (caller
  // filters it out of the active list at that point).
  _advanceAgent3CargoDrop(tw, dt) {
    const FALL_MS = 150;
    const TIP_MS = 380;
    tw.dropElapsed += dt;
    if (tw.dropPhase === 'fall') {
      const t = Math.min(1, tw.dropElapsed / FALL_MS);
      const ease = t * t; // accelerating, gravity-like
      tw.mesh.position.lerpVectors(tw.fallStart, tw.fallEndPos, ease);
      tw.mesh.quaternion.copy(tw.q0); // still mid-roll, not rotating further yet
      if (t >= 1) {
        tw.dropPhase = 'tip';
        tw.dropElapsed = 0;
      }
      return true;
    }
    const t = Math.min(1, tw.dropElapsed / TIP_MS);
    const p = t * t * (3 - 2 * t); // smoothstep, settles gently
    // The remaining 45 degrees of the same roll, about the same fixed axis
    // and pivot - not a new, independently-invented rotation.
    const delta = new THREE.Quaternion().setFromAxisAngle(tw.axis, (Math.PI / 4) * p);
    tw.mesh.position.copy(tw.pivot).add(tw.centerOffset0.clone().applyQuaternion(delta));
    tw.mesh.quaternion.copy(delta).multiply(tw.q0);
    return t < 1;
  }

  // Welds every completed goal line into one rigid body (a connector rod
  // between each 4-adjacent pair of its racers) and sends the whole line
  // rolling one cell toward its own open/entrance side in lockstep, dragging
  // any cargo paired with a vacated goal cell out of its nook along with it.
  // Purely cosmetic - runs once, after everyone has already finished, so it
  // never touches blockGrid/pathfinding state.
  _startAgent3Celebration() {
    this._agent3CelebrationStarted = true;
    const goalAt = (x, y) => this.mapGoals.find((g) => g.bx === x && g.by === y);
    const racerAt = (x, y) => this.mapRacers.find((r) => r.bx === x && r.by === y);

    const cellSize = this.forwardStep;
    const blockStep = MAZE_RATIO * cellSize;
    const barRadius = cellSize * 0.07;
    const barMat = new THREE.MeshStandardMaterial({ color: 0x9aa0aa, roughness: 0.55, metalness: 0.2 });
    for (const g of this.mapGoals) {
      for (const [dx, dy] of [[1, 0], [0, 1]]) { // only +x/+y so each pair is only ever built once
        const other = goalAt(g.bx + dx, g.by + dy);
        if (!other || other.groupId !== g.groupId) continue;
        const racerA = racerAt(g.bx, g.by);
        const racerB = racerAt(other.bx, other.by);
        if (!racerA || !racerB) continue;
        const geo = new THREE.CylinderGeometry(barRadius, barRadius, blockStep * 0.8, 12);
        const mesh = new THREE.Mesh(geo, barMat);
        // CylinderGeometry stands upright (its length runs along Y) by
        // default - tip it onto its side along whichever axis this pair is
        // adjacent on.
        if (dx) mesh.rotation.z = Math.PI / 2;
        if (dy) mesh.rotation.x = Math.PI / 2;
        mesh.position.set(this._mapWorldX(g.bx + dx / 2), this.apothem, this._mapWorldZ(g.by + dy / 2));
        this.scene.add(mesh);
        this._agent3Connectors.push({ mesh, racerA, racerB });
      }
    }

    // Slower than any normal-play speed setting - a deliberate, ceremonial
    // roll rather than more gameplay movement. A whole goal LINE moves as
    // one rigid, perfectly synchronised group: every racer in it uses the
    // exact same distance and tempo, decided once per line by whichever
    // cargo colour that line carries (a line's cargo is always one colour -
    // see carveCargoAndEmptySide) rather than per racer, so there's never a
    // mix of some racers going half a cell and others a full cell, or some
    // faster and some slower, within the same welded line.
    const SLOW_TUMBLE_DURATION = 480;
    const SLOW_PAUSE_BETWEEN = 160;
    const FAST_TUMBLE_DURATION = 220;
    const FAST_PAUSE_BETWEEN = 70;

    const lineKind = new Map();
    for (const c of this.mapCargo) if (!lineKind.has(c.groupId)) lineKind.set(c.groupId, c.kind);

    for (const racer of this.mapRacers.slice()) {
      const goal = goalAt(racer.bx, racer.by);
      if (!goal || !goal.openDir) continue;
      const { dx, dy } = goal.openDir;
      const fromBx = racer.bx, fromBy = racer.by;
      const dir = dx === 1 ? RIGHT : dx === -1 ? LEFT : dy === 1 ? BACKWARD : FORWARD;
      const kind = lineKind.get(goal.groupId) ?? null; // whole line's cargo colour, not just this cell's

      if (kind === 1) {
        // Blue line: every member does the same fast three-tumble flick -
        // 0.75 of a block cell (each tumble covers a quarter-cell, same as
        // any other move). RollingShape.startMove only ever plays up to 2 at
        // once, so this fires as a two-tumble startMove now, then one more
        // lone tumble once that settles (see _updateAgent3Celebration).
        // bx/by deliberately NOT advanced - the racer never reaches a full
        // cell's true centre.
        racer.shape.tumbleDuration = FAST_TUMBLE_DURATION;
        racer.shape.pauseBetween = FAST_PAUSE_BETWEEN;
        racer.shape.startMove(dir);
        racer._agent3ExtraTumbleDir = dir;
      } else {
        racer.bx += dx;
        racer.by += dy;
        racer.shape.tumbleDuration = SLOW_TUMBLE_DURATION;
        racer.shape.pauseBetween = SLOW_PAUSE_BETWEEN;
        racer.shape.startMove(dir);
        racer.pendingDir = dir;
      }

      const cargoIndex = this.mapCargo.findIndex((c) => c.goalBx === fromBx && c.goalBy === fromBy);

      if (cargoIndex < 0) continue;
      const mesh = this.mapCargoMeshes[cargoIndex];
      if (kind === 1) {
        // Blue: rigid rod to the racer's centre, tumbling right along with
        // it (doesn't stay upright) - both the crate's position AND its own
        // orientation are expressed once in the racer's own (rotating)
        // local frame, then re-derived every frame from the racer's CURRENT
        // orientation, so the whole rigid attachment - point and facing
        // alike - swings and spins together with the racer's roll.
        const q0Inv = racer.shape.group.quaternion.clone().invert();
        const localOffset = mesh.position.clone().sub(racer.shape.group.position).applyQuaternion(q0Inv);
        this._agent3CargoTweens.push({
          mesh, racer, mode: 'swing', localOffset, q0Inv, dirX: dx, dirZ: dy,
        });
      } else {
        // Yellow: plain flat drag, never leaves the ground.
        this._agent3CargoTweens.push({
          mesh,
          racer,
          mode: 'drag',
          offsetX: mesh.position.x - racer.shape.group.position.x,
          offsetZ: mesh.position.z - racer.shape.group.position.z,
          restY: mesh.position.y,
        });
      }
    }
  }

  _mapCellAvailable(x, y, racer) {
    if (!this.blockGrid.blockOpen(x, y)) return false;
    if (this.mapStrategy === 'agent2' || this.mapStrategy === 'agent3' || this.mapStrategy === 'agent4' || this.mapStrategy === 'compare') {
      if (this.mapStrategy === 'agent4' && racer.robotType !== 'B' && this._agent4ReservedForB(x, y)) return false;
      // Any cell another racer stands on is taken - including one that has
      // stopped on a goal, which is a permanent obstacle to everyone else.
      return !this.mapRacers.some((other) => other !== racer && other.bx === x && other.by === y);
    }
    if (this._isMapGoal(x, y)) return true;
    // Only an exact-same-cell occupancy counts as a collision - racers may
    // freely stand right next to each other, they just can't both be on the
    // same square at once.
    return !this.mapRacers.some((other) =>
      other !== racer &&
      other.status !== 'reached' &&
      other.bx === x && other.by === y
    );
  }

  // True when (x,y) is a goal cell whose line has exactly one empty slot
  // left and no type-B racer has settled on that line yet - in which case
  // that one remaining cell is reserved for a type-B racer, and type A must
  // not be allowed to take it (checked live off current racer state each
  // call, not a persisted claim, so there is nothing to go stale). Once a
  // second-to-last cell fills or a B does arrive, this stops applying on
  // its own - no bookkeeping to clear.
  //
  // Also true unconditionally for any cell in a line currently mid-recenter
  // (agent4LinesRecentering - see _agent4CheckLineForRecenter): the center
  // cell is briefly, genuinely empty there while its B walks around to enter
  // it, and type A must not be allowed to slip into it during that window.
  _agent4ReservedForB(x, y) {
    const goal = this.mapGoals.find((g) => g.bx === x && g.by === y);
    if (!goal) return false;
    if (this.agent4LinesRecentering?.has(goal.groupId)) return true;
    const lineGoals = this.mapGoals.filter((g) => g.groupId === goal.groupId);
    let reachedCount = 0;
    let reachedB = 0;
    let thisCellReached = false;
    for (const r of this.mapRacers) {
      if (r.status !== 'reached') continue;
      if (!lineGoals.some((g) => g.bx === r.bx && g.by === r.by)) continue;
      reachedCount++;
      if (r.robotType === 'B') reachedB++;
      if (r.bx === x && r.by === y) thisCellReached = true;
    }
    if (thisCellReached) return false; // already settled - moot for availability
    return reachedB === 0 && reachedCount === lineGoals.length - 1;
  }

  // Once a goal line fills up completely, moves its type-B racer to the
  // line's center cell if it isn't there already - purely a post-completion
  // repositioning, not a routing/reservation concern, so it runs once
  // everyone involved has already stopped moving on their own and can't
  // deadlock with anything still actively pathfinding. Yellow and blue
  // lines need genuinely different moves (see _agent4QueueYellowRecenter /
  // _agent4QueueBlueRecenter for why), so this only figures out THAT a
  // move is needed and which racer is B, then hands off to whichever one
  // applies.
  _agent4CheckLineForRecenter(groupId) {
    if (this.agent4LinesResolved.has(groupId)) return;
    const lineGoals = this.mapGoals.filter((g) => g.groupId === groupId).sort((a, b) => a.posIndex - b.posIndex);
    if (!lineGoals.length) return;
    const occupants = lineGoals.map((g) => this.mapRacers.find((r) => r.status === 'reached' && r.bx === g.bx && r.by === g.by));
    if (occupants.some((r) => !r)) return; // not every cell filled yet

    this.agent4LinesResolved.add(groupId); // this line is decided, one way or another - never re-check it

    const centerIdx = lineGoals.findIndex((g) => g.isCenter);
    if (occupants[centerIdx].robotType === 'B') return; // already centered

    const bIdx = occupants.findIndex((r) => r.robotType === 'B');
    if (bIdx === -1) return; // no B ever settled on this line at all - nothing to move

    if (lineGoals[0].kind === 0) this._agent4QueueYellowRecenter(lineGoals, occupants, centerIdx, bIdx);
    else this._agent4QueueBlueRecenter(groupId, lineGoals, occupants, centerIdx, bIdx);
  }

  // Yellow line: B steps sideways onto the open entrance ground next to its
  // own cell (vacating it); the chain of A's between B's old spot and the
  // center each shift one step toward that gap, closing it and leaving the
  // center cell empty; B then walks along the entrance-side row to above
  // the center and steps back in. Every hop is a single real cell-to-cell
  // move - nothing teleports. This only COMPUTES that plan and hands it to
  // agent4RecenterQueue - _updateAgent4Recenter is what actually executes
  // it, one hop at a time, since the very first hop (B's exit) can't
  // safely assume the entrance cell is free: a still-'solving' racer could
  // happen to be resting right there at this exact instant (it's ordinary
  // open ground, nothing marks it as reserved), so committing to the move
  // here without checking could stack two racers on one cell.
  _agent4QueueYellowRecenter(lineGoals, occupants, centerIdx, bIdx) {
    const groupId = lineGoals[0].groupId;
    const openDir = lineGoals[bIdx].openDir;
    const entranceOf = (i) => ({ fx: lineGoals[i].bx + openDir.dx, fy: lineGoals[i].by + openDir.dy });
    const step = bIdx < centerIdx ? 1 : -1;
    // The chain shift itself (every OTHER racer between B's old spot and
    // the center, each moving into the cell the next one in line just
    // vacated) is safe to fire in one synchronous batch once B's exit has
    // actually happened, exactly like agent4ChainYield does elsewhere:
    // every destination in this loop is a cell we already know (from
    // `occupants` above) is currently held by a 'reached' racer of this
    // SAME line, which nothing outside this line can ever step onto (lines
    // are always >=MIN_LINE_GAP apart) - so there's no external interference
    // to guard against here, only the exit and the entrance-row walk (both
    // on ordinary open ground) need the per-hop availability check.
    const chainSteps = [];
    for (let i = bIdx; i !== centerIdx; i += step) chainSteps.push({ racer: occupants[i + step], to: { fx: lineGoals[i].bx, fy: lineGoals[i].by } });

    const walkPath = [];
    for (let i = bIdx + step; ; i += step) {
      walkPath.push(entranceOf(i));
      if (i === centerIdx) break;
    }
    walkPath.push({ fx: lineGoals[centerIdx].bx, fy: lineGoals[centerIdx].by });

    this.agent4LinesRecentering.add(groupId); // blocks new arrivals here until B is done - see _agent4ReservedForB / lineHasReachedB
    this.agent4RecenterQueue.push({ phase: 'exit', racer: occupants[bIdx], exitCell: entranceOf(bIdx), chainSteps, walkPath, groupId });
  }

  // Blue line: no sideways room exists at all (see carveCargoAndEmptySide in
  // agent4.js), so instead the WHOLE line rolls one cell at a time along its
  // own axis, in lockstep, until B lands on centerIdx. Every occupant keeps
  // its spacing throughout (a rigid shift), so every round, every occupant
  // except the one at the shift's trailing edge moves into a cell the
  // occupant ahead of it in the batch currently holds - this line's own
  // already-accounted-for ground, safe to fire with no availability check,
  // exactly like the yellow chain-steps above, no matter how many rounds
  // have passed or whether that cell happens to be past either end. Only
  // the trailing occupant's hops - one per round, same occupant the whole
  // shift - ever move into ground the batch hasn't already claimed, and
  // that ground, while forced open at map-gen time out to exactly centerIdx
  // cells deep on BOTH ends (see agent4.js) - always enough, since centerIdx
  // is also the largest distance any occupant could ever need to travel
  // past an end (B can land at most centerIdx cells off-center to begin
  // with) - is still checked live: a still-'solving' racer could genuinely
  // be resting out there right now, nothing marks it as reserved.
  //
  // Once the shift lands, whichever occupants ended up off the actual line
  // (index outside the line's own 0..n-1 range) are no longer sitting on a
  // goal at all - they're handed back to ordinary pathfinding (status back
  // to 'solving') to walk themselves back in and refill whatever the shift
  // vacated at the other end, exactly like any other still-unsettled racer.
  _agent4QueueBlueRecenter(groupId, lineGoals, occupants, centerIdx, bIdx) {
    const n = lineGoals.length;
    const shift = centerIdx - bIdx;
    const dir = shift > 0 ? 1 : -1;
    const axisDx = lineGoals[1].bx - lineGoals[0].bx;
    const axisDy = lineGoals[1].by - lineGoals[0].by;
    const cellAt = (i) => ({ fx: lineGoals[0].bx + axisDx * i, fy: lineGoals[0].by + axisDy * i });

    // Every occupant except the one at the trailing edge (in the direction
    // of the shift) always moves into a cell the occupant "ahead" of it in
    // the batch currently holds, whatever round it is - safe with no check,
    // same as the yellow chain-steps. Only the trailing occupant ever moves
    // into ground our own batch hasn't already claimed, round after round -
    // that's the one whose every hop needs the live check.
    const needsCheck = occupants.map((_, i) => { const nb = i + dir; return nb < 0 || nb > n - 1; });
    const steps = [];
    for (let round = 1; round <= Math.abs(shift); round++) {
      steps.push(occupants.map((racer, i) => ({ racer, to: cellAt(i + dir * round), needsCheck: needsCheck[i] })));
    }
    const driftedRacers = occupants.filter((racer, i) => { const f = i + shift; return f < 0 || f > n - 1; });

    // The cells NOT vacated by the shift (everyone whose final index stays
    // on the line) are permanently spoken for the instant this job is
    // created, even though the shift hasn't visually reached them yet -
    // nothing outside this job can ever touch them meanwhile (see the
    // needsCheck reasoning above). Locking them now, and forever, keeps
    // agent4ChooseMove's own A* (see sensedOpen in agent4.js) from ever
    // planning a route through them once a drifted racer comes back to
    // refill whatever's left open at the other end - otherwise a returning
    // racer would happily chain-yield the freshly-centered B (or any other
    // already-settled survivor) right back out of position. The vacated
    // cells themselves stay deliberately UNlocked: however many racers it
    // takes to refill them sort themselves out however they like, exactly
    // like any other ordinary line-filling - there's no "correct" specific
    // occupant for those, so there's nothing there worth protecting.
    const finalIndices = occupants.map((_, i) => i + shift).filter((f) => f >= 0 && f <= n - 1);
    for (const idx of finalIndices) this.agent4LockedCells.add(`${lineGoals[idx].bx},${lineGoals[idx].by}`);

    this.agent4LinesRecentering.add(groupId); // blocks new arrivals here until the whole shift settles - see _agent4ReservedForB / lineHasReachedB
    this.agent4RecenterQueue.push({ phase: 'blueShift', groupId, steps, round: 0, driftedRacers });
  }

  // Advances every in-flight agent4CheckLineForRecenter job, one hop per
  // tick once its racer's last tumble has actually finished - RollingShape
  // silently no-ops startMove() while already busy (see js/roller.js), and
  // _applyMapMove doesn't check that return value before committing the
  // logical bx/by move regardless, so calling it on a still-tumbling racer
  // desyncs its visual position from its grid position (the tumble in
  // progress plays out and stops, but the racer is now logically somewhere
  // else - looking, at a glance, like it froze mid-roll). Three phases:
  // - 'exit' (yellow): waiting for B's own vacate-the-line hop AND every
  //   chain-shift racer to be idle before firing all of them in one
  //   synchronous batch (safe once idle - see _agent4QueueYellowRecenter for
  //   why those destinations can't collide with each other); the job moves
  //   on to phase 'walk'. A chain-shift racer can plausibly still be
  //   mid-tumble here even though every occupant was 'reached' when the
  //   line was first found complete - completing a move and completing its
  //   own tumble animation are two different events, and this can run mere
  //   milliseconds after the very last one landed.
  // - 'walk' (yellow): B's own remaining hops along the entrance row and
  //   back into the center, one per tick, each re-checked for safety the
  //   same way.
  // - 'blueShift' (blue): delegated to _advanceAgent4BlueShift - a whole
  //   round (every occupant, one cell) fires together once every occupant
  //   is confirmed idle, same reasoning as yellow's chain-steps, just
  //   applied to the entire line instead of a partial chain.
  // Every wait just keeps the job queued and tries again next tick if
  // something isn't ready yet, rather than forcing a move through.
  _updateAgent4Recenter() {
    if (!this.agent4RecenterQueue.length) return;
    this.agent4RecenterQueue = this.agent4RecenterQueue.filter((job) => {
      if (job.phase === 'blueShift') return this._advanceAgent4BlueShift(job);
      if (job.racer.shape.isBusy() || job.racer.pendingDir) return true;
      if (job.phase === 'exit') {
        if (job.chainSteps.some(({ racer }) => racer.shape.isBusy() || racer.pendingDir)) return true;
        if (!this._mapCellAvailable(job.exitCell.fx, job.exitCell.fy, job.racer)) return true;
        this._applyMapMove(job.racer, job.exitCell);
        for (const { racer, to } of job.chainSteps) this._applyMapMove(racer, to);
        job.phase = 'walk';
        job.path = job.walkPath;
        return true;
      }
      if (!job.path.length) return false;
      const next = job.path[0];
      if (!this._mapCellAvailable(next.fx, next.fy, job.racer)) return true;
      job.path.shift();
      this._applyMapMove(job.racer, next);
      if (!job.path.length) this.agent4LinesRecentering.delete(job.groupId); // just entered the center - already logically occupied, safe to unblock now
      return job.path.length > 0;
    });
  }

  // One round of a blue-line shift: every occupant moves exactly one cell,
  // all in the same tick, once every single one of them (not just the
  // trailing one whose target this round needs checking) is confirmed idle
  // - the whole line is one rigid block for the duration of the shift, so
  // even a racer whose own hop this round is perfectly safe still needs its
  // NEIGHBOURS settled first, or the round after it would find them mid-
  // tumble. Once every round has fired, whichever occupants ended up off
  // the line are handed back to ordinary pathfinding.
  _advanceAgent4BlueShift(job) {
    const round = job.steps[job.round];
    if (round.some(({ racer }) => racer.shape.isBusy() || racer.pendingDir)) return true;
    if (round.some(({ to, needsCheck, racer }) => needsCheck && !this._mapCellAvailable(to.fx, to.fy, racer))) return true;
    for (const { racer, to } of round) this._applyMapMove(racer, to);
    job.round += 1;
    if (job.round < job.steps.length) return true;
    for (const racer of job.driftedRacers) racer.status = 'solving';
    this.agent4LinesRecentering.delete(job.groupId);
    return false;
  }

  // Tries to make `next` walkable for `racer` right now by asking whichever
  // racer is occupying it to step aside - and if that racer has nowhere
  // free to go, asking whoever is blocking IT to move first, and so on.
  // Whoever in the chain actually has room moves immediately, so the whole
  // line shuffles over by one instead of the original racer waiting or
  // detouring around a queue that had room to clear all along.
  _tryClearWayFor(racer, next) {
    if (this._mapCellAvailable(next.fx, next.fy, racer)) return true;
    const blocker = this.mapRacers.find((other) => other !== racer && other.bx === next.fx && other.by === next.fy);
    if (!blocker) return false; // blocked by a wall, not a racer - nothing to clear

    // Whoever is objectively closer to finishing its own current route wins
    // the cell; the other waits or detours instead. Without this,
    // two racers whose routes both genuinely need the same cell (a shared
    // chokepoint) just keep evicting each other back and forth forever -
    // racer A displaces B, B's own path says to come straight back so it does,
    // immediately re-displacing A, on and on.
    const racerRemaining = racer.path ? racer.path.length - racer.pathIndex : Infinity;
    const blockerRemaining = blocker.path ? blocker.path.length - blocker.pathIndex : Infinity;
    const racerHasPriority = racerRemaining < blockerRemaining ||
      (racerRemaining === blockerRemaining && racer.id < blocker.id);
    if (!racerHasPriority) return false;

    if (!this._forceVacate(blocker, new Set([racer.id]))) return false;
    return this._mapCellAvailable(next.fx, next.fy, racer);
  }

  // Moves a still-solving `racer` out of the way into any open neighbouring
  // cell, recursing through whoever is blocking its own neighbours first if
  // none is immediately free, so a whole line can shuffle over by one.
  _forceVacate(racer, visited, depth = 0) {
    // Already mid-animation from its own turn earlier this same tick -
    // racer.bx/by is already updated for that move, so moving it again now
    // would double-move it within one tick and restart its animation.
    //
    // pendingDir means the racer has completed only the FIRST of the two
    // tumbles that make up one logical cell-move and is momentarily idle
    // waiting for the main loop to fire the second. It looks free (isBusy is
    // false) but it is really mid-move: calling _applyMapMove on it now would
    // overwrite that queued second tumble, so it would travel only half a
    // cell and come to rest stranded between two cells. Treat it as busy.
    if (racer.shape.isBusy() || racer.pendingDir || depth > 6 || visited.has(racer.id)) return false;
    if (racer.status !== 'solving') return false;
    visited.add(racer.id);

    const neighbors = Object.values(MAP_DIR_DELTAS)
      .map(({ dx, dy }) => ({ fx: racer.bx + dx, fy: racer.by + dy }))
      .filter((cell) => this.blockGrid.blockOpen(cell.fx, cell.fy));

    const settle = (cell) => {
      const oldCell = { bx: racer.bx, by: racer.by };
      racer.path = null;
      racer.pathIndex = 0;
      racer.blockedAttempts = 0;
      this._updateMapPathDots(racer, null);
      // The racer's very next A* replan will otherwise often find that the
      // shortest route back to wherever it's headed cuts right back through
      // the cell it just vacated, causing it to immediately step back - a
      // visible yo-yo with whoever it made way for. Closing that one cell off
      // for a few steps forces an actual detour instead.
      racer.avoidCell = oldCell;
      racer.avoidSteps = 3;
      this._applyMapMove(racer, cell);
    };

    let free = neighbors.filter((cell) => this._mapCellAvailable(cell.fx, cell.fy, racer));
    // Prefer anywhere other than the cell it just came from - that cell is
    // often the only currently-free neighbour (it was just vacated), which
    // otherwise sends the racer straight back where it started the moment
    // someone else wants its new spot: a visible immediate bounce, not an
    // actual detour.
    if (racer.previousCell) {
      const notPrevious = free.filter((cell) => cell.fx !== racer.previousCell.bx || cell.fy !== racer.previousCell.by);
      if (notPrevious.length) free = notPrevious;
    }
    if (free.length) {
      settle(free[0]);
      return true;
    }

    for (const cell of neighbors) {
      const occupant = this.mapRacers.find((other) => other !== racer && other.bx === cell.fx && other.by === cell.fy);
      if (!occupant || visited.has(occupant.id)) continue;
      if (this._forceVacate(occupant, visited, depth + 1)) {
        settle(cell);
        return true;
      }
    }
    return false;
  }

  _choosePathMove(racer) {
    // Global planning uses only the fixed obstacle map. Other racers are a
    // local scheduling concern and must not distort or temporarily erase the
    // true shortest path.
    if (!racer.path || racer.pathIndex >= racer.path.length - 1) {
      const staticOpen = (x, y) => this.blockGrid.blockOpen(x, y) &&
        !(racer.avoidSteps > 0 && racer.avoidCell && x === racer.avoidCell.bx && y === racer.avoidCell.by);
      racer.path = findPath(
        staticOpen,
        this.blockGrid.blocksX,
        { fx: racer.bx, fy: racer.by },
        { fx: racer.assignedGoal.bx, fy: racer.assignedGoal.by }
      );
      if (!racer.path && racer.avoidSteps > 0) {
        racer.avoidSteps = 0;
        racer.avoidCell = null;
        racer.path = findPath(
          this.blockGrid.blockOpen,
          this.blockGrid.blocksX,
          { fx: racer.bx, fy: racer.by },
          { fx: racer.assignedGoal.bx, fy: racer.assignedGoal.by }
        );
      }
      racer.pathIndex = 0;
      this._updateMapPathDots(racer, racer.path);
    }
    if (!racer.path || racer.path.length < 2) return null;

    const next = racer.path[racer.pathIndex + 1];
    if (this._tryClearWayFor(racer, next)) {
      racer.blockedAttempts = 0;
      // avoidSteps counts down centrally in _applyMapMove, on every
      // successful step regardless of strategy.
      racer.pathIndex += 1;
      this._updateMapPathDots(racer, racer.path.slice(racer.pathIndex));
      return next;
    }

    // Usually a moving blocker clears by itself, so wait without changing the
    // planned line. Only a persistent mutual block triggers a one-cell local
    // yield; A* then computes a fresh static shortest path from that new cell.
    racer.blockedAttempts += 1;
    if (racer.blockedAttempts < 30) return null;
    return this._chooseLocalYieldMove(racer, next);
  }

  _chooseLocalYieldMove(racer, blockedNext) {
    const blockers = this.mapRacers.filter((other) =>
      other !== racer && other.status !== 'reached' &&
      Math.abs(other.bx - blockedNext.fx) + Math.abs(other.by - blockedNext.fy) <= 1
    );
    const forceYield = racer.blockedAttempts >= 180;
    if (!forceYield && blockers.some((other) => other.shape.isBusy())) return null;
    const myRemaining = racer.path ? racer.path.length - racer.pathIndex : Infinity;
    const shouldYield = blockers.some((other) => {
      const otherRemaining = other.path ? other.path.length - other.pathIndex : Infinity;
      return otherRemaining < myRemaining || (otherRemaining === myRemaining && other.id < racer.id);
    });
    if (!shouldYield && !forceYield) return null;

    let candidates = Object.values(MAP_DIR_DELTAS)
      .map(({ dx, dy }) => ({ fx: racer.bx + dx, fy: racer.by + dy }))
      .filter((cell) =>
        !(cell.fx === blockedNext.fx && cell.fy === blockedNext.fy) &&
        this._mapCellAvailable(cell.fx, cell.fy, racer)
      );
    const fresh = candidates.filter((cell) =>
      !racer.previousCell || cell.fx !== racer.previousCell.bx || cell.fy !== racer.previousCell.by
    );
    if (fresh.length) candidates = fresh;
    if (!candidates.length) return null;

    // Agent2 racers have no assignedGoal (it's null until a goal is claimed
    // mid-run) - fall back to whichever known goal reference this racer
    // actually has, or drop the goal-ward term entirely while still blindly
    // exploring.
    const goalRef = racer.assignedGoal || racer.claimedGoal || null;
    candidates.sort((a, b) => {
      const clearance = (cell) => Math.min(...this.mapRacers
        .filter((other) => other !== racer && other.status !== 'reached')
        .map((other) => Math.abs(other.bx - cell.fx) + Math.abs(other.by - cell.fy)), 99);
      const score = (cell) => clearance(cell) * 100 -
        (goalRef ? Math.abs(cell.fx - goalRef.bx) + Math.abs(cell.fy - goalRef.by) : 0);
      return score(b) - score(a);
    });
    racer.blockedAttempts = 0;
    racer.avoidCell = { bx: racer.bx, by: racer.by };
    racer.avoidSteps = 3;
    racer.path = null;
    racer.pathIndex = 0;
    this._updateMapPathDots(racer, null);
    return candidates[0];
  }

  _updateMapPathDots(racer, path) {
    if (!racer.pathDots) return;
    const showsDots = this.mapStrategy === 'path' || this.mapStrategy === 'agent' || this.mapStrategy === 'agent2' || this.mapStrategy === 'agent3' || this.mapStrategy === 'agent4' || this.mapStrategy === 'compare';
    if (!showsDots || !path || path.length < 2) {
      racer.pathDots.count = 0;
      racer.pathGlow.count = 0;
      racer.pathDots.instanceMatrix.needsUpdate = true;
      racer.pathGlow.instanceMatrix.needsUpdate = true;
      return;
    }
    const rotation = new THREE.Quaternion().setFromAxisAngle(PITCH_AXIS, -Math.PI / 2);
    const scale = new THREE.Vector3(1, 1, 1);
    const matrix = new THREE.Matrix4();
    const remaining = path.slice(1);
    remaining.forEach((cell, index) => {
      matrix.compose(
        new THREE.Vector3(this._mapWorldX(cell.fx), 0.055, this._mapWorldZ(cell.fy)),
        rotation,
        scale
      );
      racer.pathDots.setMatrixAt(index, matrix);
      racer.pathGlow.setMatrixAt(index, matrix);
    });
    racer.pathDots.count = remaining.length;
    racer.pathGlow.count = remaining.length;
    racer.pathDots.instanceMatrix.needsUpdate = true;
    racer.pathGlow.instanceMatrix.needsUpdate = true;
  }

  _chooseExplorationMove(racer) {
    const candidates = Object.values(MAP_DIR_DELTAS)
      .map(({ dx, dy }) => ({ fx: racer.bx + dx, fy: racer.by + dy }))
      .filter((cell) => this._mapCellAvailable(cell.fx, cell.fy, racer));
    if (!candidates.length) return null;

    // Discovery comes first; visit count prevents short back-and-forth loops.
    // Distance to the visible goal is only a tie-breaker, not a path search.
    candidates.sort((a, b) => {
      const visitsA = racer.visitCounts.get(`${a.fx},${a.fy}`) || 0;
      const visitsB = racer.visitCounts.get(`${b.fx},${b.fy}`) || 0;
      if (visitsA !== visitsB) return visitsA - visitsB;
      const goalA = Math.abs(a.fx - racer.assignedGoal.bx) + Math.abs(a.fy - racer.assignedGoal.by);
      const goalB = Math.abs(b.fx - racer.assignedGoal.bx) + Math.abs(b.fy - racer.assignedGoal.by);
      return goalA - goalB || Math.random() - 0.5;
    });
    return candidates[0];
  }

  // "Agent" strategy, phase 1: nobody has found the goal yet. Unlike
  // _chooseExplorationMove this never reads this.mapGoal - a searching racer
  // has no sense of which way the goal is, so the only signal is its own
  // visit-count memory, with ties broken purely at random.
  _chooseAgentExploreMove(racer) {
    const candidates = Object.values(MAP_DIR_DELTAS)
      .map(({ dx, dy }) => ({ fx: racer.bx + dx, fy: racer.by + dy }))
      .filter((cell) => this._mapCellAvailable(cell.fx, cell.fy, racer));
    if (!candidates.length) return null;

    candidates.sort((a, b) => {
      const visitsA = racer.visitCounts.get(`${a.fx},${a.fy}`) || 0;
      const visitsB = racer.visitCounts.get(`${b.fx},${b.fy}`) || 0;
      if (visitsA !== visitsB) return visitsA - visitsB;
      return Math.random() - 0.5;
    });
    return candidates[0];
  }

  // "Agent" strategy, phase 2: someone else already reached the goal, so its
  // exact traveled route (this.agentTrail) is now shared knowledge. Rather
  // than solving its own fresh shortest path to the goal, a racer in this
  // phase heads for the nearest cell on that known trail and rides it the
  // rest of the way in - it moves by reference to another racer's discovery,
  // not by independently re-deriving the optimal route.
  _buildTrailFollowPath(racer) {
    const trail = this.agentTrail;
    if (!trail || !trail.length) return null;

    let joinIndex = 0;
    let bestDist = Infinity;
    for (let i = 0; i < trail.length; i++) {
      const d = Math.abs(trail[i].fx - racer.bx) + Math.abs(trail[i].fy - racer.by);
      if (d < bestDist) { bestDist = d; joinIndex = i; }
    }
    const joinCell = trail[joinIndex];

    let approach;
    if (racer.bx === joinCell.fx && racer.by === joinCell.fy) {
      approach = [{ fx: racer.bx, fy: racer.by }];
    } else {
      const staticOpen = (x, y) => this.blockGrid.blockOpen(x, y) &&
        !(racer.avoidSteps > 0 && racer.avoidCell && x === racer.avoidCell.bx && y === racer.avoidCell.by);
      approach = findPath(staticOpen, this.blockGrid.blocksX, { fx: racer.bx, fy: racer.by }, { fx: joinCell.fx, fy: joinCell.fy })
        || findPath(this.blockGrid.blockOpen, this.blockGrid.blocksX, { fx: racer.bx, fy: racer.by }, { fx: joinCell.fx, fy: joinCell.fy });
      if (!approach) return null;
    }
    return approach.concat(trail.slice(joinIndex + 1));
  }

  _chooseDiscoveredPathMove(racer) {
    if (!racer.path || racer.pathIndex >= racer.path.length - 1) {
      racer.path = this._buildTrailFollowPath(racer);
      racer.pathIndex = 0;
      this._updateMapPathDots(racer, racer.path);
    }
    if (!racer.path || racer.path.length < 2) return null;

    const next = racer.path[racer.pathIndex + 1];
    if (this._tryClearWayFor(racer, next)) {
      racer.blockedAttempts = 0;
      racer.pathIndex += 1;
      this._updateMapPathDots(racer, racer.path.slice(racer.pathIndex));
      return next;
    }

    racer.blockedAttempts += 1;
    if (racer.blockedAttempts < 30) return null;
    return this._chooseLocalYieldMove(racer, next);
  }


  // ---------------------------------------------------------------------
  // Camera, input, and the render loop (shared by both modes).
  // ---------------------------------------------------------------------

  _setupCameraControls() {
    this.cameraOrbit = {
      theta: 0,
      elevation: CAMERA_ELEVATION_DEFAULT,
      radius: CAMERA_RADIUS_DEFAULT,
    };
    // A smoothed follow anchor, separate from the shape's raw (jerky,
    // stop-start) tumble position - both the camera position and its
    // look-at point are derived from this so they never disagree about
    // where "here" is, which is what made the view shudder.
    this._camTarget = new THREE.Vector3(0, this.apothem, 0);
    this._dragging = false;
    this._dragMode = 'orbit';
    this._lastPointerX = 0;
    this._lastPointerY = 0;

    this._onPointerDown = (e) => {
      this._dragging = true;
      this._dragMode = e.shiftKey ? 'pan' : 'orbit';
      this._lastPointerX = e.clientX;
      this._lastPointerY = e.clientY;
      this.canvas.setPointerCapture(e.pointerId);
    };
    this._onPointerMove = (e) => {
      if (!this._dragging) return;
      const deltaX = e.clientX - this._lastPointerX;
      const deltaY = e.clientY - this._lastPointerY;
      this._lastPointerX = e.clientX;
      this._lastPointerY = e.clientY;
      if (deltaX || deltaY) this._cameraManualUntil = performance.now() + CAMERA_RETURN_DELAY_MS;
      if (this._dragMode === 'pan') {
        const scale = this.cameraOrbit.radius * 0.0024;
        const theta = this.cameraOrbit.theta;
        const right = new THREE.Vector3(Math.cos(theta), 0, -Math.sin(theta));
        const forward = new THREE.Vector3(-Math.sin(theta), 0, -Math.cos(theta));
        this._camTarget.addScaledVector(right, -deltaX * scale);
        this._camTarget.addScaledVector(forward, deltaY * scale);
        return;
      }
      this.cameraOrbit.theta -= deltaX * ORBIT_SPEED;
      this.cameraOrbit.elevation = Math.min(
        CAMERA_ELEVATION_MAX,
        Math.max(CAMERA_ELEVATION_MIN, this.cameraOrbit.elevation - deltaY * TILT_SPEED)
      );
    };
    this._onPointerUp = (e) => {
      this._dragging = false;
      if (this.canvas.hasPointerCapture(e.pointerId)) {
        this.canvas.releasePointerCapture(e.pointerId);
      }
    };
    this._onWheel = (e) => {
      e.preventDefault();
      this._cameraManualUntil = performance.now() + CAMERA_RETURN_DELAY_MS;
      // Multiplicative zoom keeps each notch feeling the same size whether
      // you're zoomed in close or all the way out across the wide range.
      const factor = Math.exp(e.deltaY * ZOOM_LOG_SPEED);
      this.cameraOrbit.radius = Math.min(
        CAMERA_RADIUS_MAX,
        Math.max(CAMERA_RADIUS_MIN, this.cameraOrbit.radius * factor)
      );
    };

    this.canvas.style.touchAction = 'none';
    this.canvas.addEventListener('pointerdown', this._onPointerDown);
    this.canvas.addEventListener('pointermove', this._onPointerMove);
    this.canvas.addEventListener('pointerup', this._onPointerUp);
    this.canvas.addEventListener('pointercancel', this._onPointerUp);
    this.canvas.addEventListener('wheel', this._onWheel, { passive: false });
  }

  _teardownCameraControls() {
    this.canvas.removeEventListener('pointerdown', this._onPointerDown);
    this.canvas.removeEventListener('pointermove', this._onPointerMove);
    this.canvas.removeEventListener('pointerup', this._onPointerUp);
    this.canvas.removeEventListener('pointercancel', this._onPointerUp);
    this.canvas.removeEventListener('wheel', this._onWheel);
  }

  _onKeyDown(e) {
    // Alt+3 toggles between the 3D and 2D views.
    if (e.altKey && (e.key === '3' || e.code === 'Digit3')) {
      e.preventDefault();
      this.toggleView();
      return;
    }

  }

  _updateCamera(dt) {
    const p = this.shape.group.position;
    // Follow the shape's horizontal motion but pin the vertical anchor to its
    // resting height, so the arc it traces mid-tumble doesn't pitch the camera.
    const anchorY = this.apothem;

    // Exponential smoothing keyed to elapsed time (not a fixed per-frame
    // factor) so the follow speed stays consistent even when frame times
    // are uneven. Smoothing the anchor itself - rather than smoothing the
    // camera position while pointing it straight at the shape's raw,
    // stop-start tumble position every frame - is what actually stops the
    // view from shuddering: position and look-at now always agree on
    // where "here" is.
    if (this.gameType === 'track' && performance.now() >= this._cameraManualUntil) {
      const leader = this.trackRacers.reduce(
        (best, racer) => racer.row > best.row ? racer : best,
        this.trackRacers[0]
      );
      const leaderPos = leader.shape.group.position;
      const lookAheadZ = leaderPos.z - CAMERA_LOOK_AHEAD_ROWS * this.forwardStep;
      const alpha = 1 - Math.exp(-dt / CAMERA_FOLLOW_TAU_MS);
      this._camTarget.lerp(new THREE.Vector3(0, anchorY, lookAheadZ), alpha);
    }

    // The orbit offset itself (theta/elevation/radius) is applied exactly,
    // not lerped - it's already-smoothed motion (from _camTarget) plus an
    // exact user-controlled offset, so there's nothing left to smooth.
    // Lerping the final position *again* here used to let it lag behind
    // the offset that the orientation (below) assumes it's already at,
    // which is exactly what made dragging the view feel like it swam -
    // position trailing while orientation snapped straight to the new
    // angle every frame, most visible while theta/elevation keep changing.
    const { theta, elevation, radius } = this.cameraOrbit;
    const horizontalRadius = radius * Math.cos(elevation);
    this.camera.position.set(
      this._camTarget.x + horizontalRadius * Math.sin(theta),
      this._camTarget.y + radius * Math.sin(elevation),
      this._camTarget.z + horizontalRadius * Math.cos(theta)
    );
    // Deriving orientation from lookAt(target) recomputes it from a
    // position-to-target vector every frame; once that vector points
    // nearly straight down (high elevation) a tiny horizontal nudge from
    // the shape moving swings the implied "roll" wildly, which read as
    // the view snapping to an angle and back. theta/elevation are already
    // exact, so build the quaternion from them directly instead - roll is
    // never introduced in the first place, at any tilt.
    const qYaw = new THREE.Quaternion().setFromAxisAngle(UP, theta);
    const qPitch = new THREE.Quaternion().setFromAxisAngle(PITCH_AXIS, -elevation);
    this.camera.quaternion.copy(qYaw.multiply(qPitch));

    this.sun.position.set(p.x - 6, anchorY + 12, p.z + 8);
    this.sun.target.position.set(p.x, anchorY, p.z);
    this.sun.target.updateMatrixWorld();

    if (this.gameType === 'map') this.shapeShadow.position.set(p.x, 0.02, p.z);
  }

  _onResize() {
    // Measure the container rather than a canvas, since the hidden view's
    // canvas reports a zero client size.
    const host = this.canvas.parentElement || this.canvas;
    const rect = host.getBoundingClientRect();
    const w = Math.round(rect.width) || window.innerWidth;
    const h = Math.round(rect.height) || window.innerHeight;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    if (this.renderer2d) this.renderer2d.resize(w, h);
  }

  _tick(now) {
    this._rafId = requestAnimationFrame((t) => this._tick(t));
    const dt = Math.min(48, now - this._lastT);
    this._lastT = now;

    if (this.running) {
      if (this.gameType === 'track') {
        for (const racer of this.trackRacers) {
          if (!racer.shape.isBusy() && !racer.finished) {
            if (racer.pendingGapMs > 0) racer.pendingGapMs -= dt;
            else this._decideNextMoveTrack(racer);
          }
          racer.shape.update(dt);
          const p = racer.shape.group.position;
          racer.shadow.position.set(p.x, 0.02, p.z);
        }
      } else {
        // compareStats only exists in compare mode. tickCount/totalTickMs
        // only advance while actually running AND the run isn't already
        // complete (completedAt === null) - pausing doesn't count against
        // them, and once every racer has settled the round count stops for
        // good instead of idling upward forever while the finished map just
        // sits there.
        //
        // "A round" means a racer actually stepped onto a new cell this
        // frame - NOT one more rendered animation frame. The game itself
        // runs at whatever the display's real framerate is (60fps and up),
        // but a racer's roll animation spans several of those frames before
        // it lands on the next cell, so MOST frames have nobody moving at
        // all (still mid-tumble, or waiting out pendingGapMs) - counting
        // every single one of those as "a round" made 总轮数 a framerate-
        // driven number with no real relationship to how much actually
        // happened. tickCount is bumped SPECULATIVELY, before this frame's
        // decisions run, so a discovery/completion _applyMapMove detects
        // during this very frame (see there) reports the round it actually
        // happened on - then rolled back below if it turns out nobody
        // actually moved, so a round that never happened is never counted
        // (and never gets a trace frame - see _compareRecordTraceFrame's
        // own call below, only reached when something did move).
        const compareRunning = this.compareStats && this.compareStats.completedAt === null;
        const perfStart = compareRunning ? performance.now() : 0;
        if (compareRunning) this.compareStats.tickCount++;
        // Snapshotted before this round's decisions run - lets each racer's
        // movingDir be read off as a plain "did bx/by change, and which
        // way" diff afterward (no need to instrument _applyMapMove itself),
        // and also doubles as this frame's "did ANYTHING actually move"
        // check below.
        const tracePositionsBefore = compareRunning
          ? this.mapRacers.map((r) => ({ bx: r.bx, by: r.by }))
          : null;
        for (const racer of this.mapRacers) {
          if (!racer.shape.isBusy()) {
            if (racer.pendingDir) {
              const dir = racer.pendingDir;
              racer.pendingDir = null;
              racer.shape.startMove(dir);
            } else if (racer.pendingGapMs > 0) {
              racer.pendingGapMs -= dt;
            } else {
              this._decideNextMoveMap(racer);
            }
          }
          racer.shape.update(dt);
          const p = racer.shape.group.position;
          racer.shadow.position.set(p.x, 0.02, p.z);
        }
        // Mode C only (no-op everywhere else) - a settled racer keeps
        // looking for somewhere fresh to reposition to instead of freezing
        // forever; see compareUpdateClusterSettle's own comment. Deliberately
        // runs AFTER the main per-racer loop above (not before), so a racer
        // that just entered the cluster this very tick already holds its
        // cell by the time any settled racer's own move gets decided here -
        // that ordering alone is what gives an arriving racer priority for
        // the same tick's cell, with no extra conflict-detection needed.
        // Still runs before the movingDir/anyMoved diff below, so any move
        // it makes this tick is correctly picked up by it.
        compareUpdateClusterSettle(this);
        if (this.mapStrategy === 'agent4') this._updateAgent4Recenter();
        if (this.mapStrategy === 'agent3' || this.mapStrategy === 'agent4') this._updateAgent3Celebration(dt);
        if (compareRunning) {
          const anyMoved = this.mapRacers.some((r, i) =>
            r.bx !== tracePositionsBefore[i].bx || r.by !== tracePositionsBefore[i].by);
          if (anyMoved) {
            this.compareStats.totalTickMs += performance.now() - perfStart;
            this._compareRecordTraceFrame(tracePositionsBefore);
          } else {
            // Nobody actually moved this frame - undo the speculative bump
            // above, so it's as if this frame never happened for counting
            // purposes. Safe to roll back unconditionally: discoveredAt/
            // completedAt only ever get set from inside _applyMapMove,
            // which never runs without also changing some racer's bx/by -
            // so if anyMoved is false, neither could have been freshly set
            // this frame either.
            this.compareStats.tickCount--;
          }
        }
      }
      this._reportStats();
    }

    if (this.view === '2d' && this.renderer2d) {
      this.renderer2d.render();
    } else {
      this._updateCamera(dt);
      this.renderer.render(this.scene, this.camera);
    }
  }
}
