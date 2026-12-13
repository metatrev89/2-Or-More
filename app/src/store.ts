/**
 * App state — a zustand mirror of the design prototype's state machine,
 * organized by domain. Screens read/write this; the API layer syncs it.
 */
import { create } from 'zustand';
import AsyncStorage from '@react-native-async-storage/async-storage';
import type { AffirmationDTO } from './api/client';
import { MOCK_AFFS } from './api/mockData';
import { photoExists, photoNameFrom, resolvePhotoName } from './media/profilePhoto';
import { setChimesMuted } from './audio/sfx';
import { dayKey, migrateLog, perDayFor, pruneLog, refileLog, withExperience, type DayLog } from './tracking/sessions';

export type OnboardingScreen =
  | 'intro' | 'signup' | 'email' | 'intake' | 'build'
  | 'review' | 'schedule' | 'paywall' | 'creation';

interface Msg { isAi: boolean; text: string; photoUri?: string }

export type Appearance = 'light' | 'dark' | 'system';
const APPEARANCE_KEY = 'twoplus_appearance';

type ScheduleFields = Partial<Pick<State, 'schedPlan' | 'freq' | 'awStart' | 'awEnd'>>;

const SCHEDULE_KEY = 'twoplus_schedule';
/**
 * Last-known affirmation set, so Home paints it instantly on launch (Dec 13).
 * Before this the set lived only in memory and every cold start waited on the
 * network — usually a token refresh AND a query, since access tokens last an
 * hour. Home still re-fetches every launch and replaces this; it is a cache,
 * never the source of truth (Postgres is). Cleared on sign-out.
 */
const AFFS_KEY = 'twoplus_affirmations';

interface State {
  // onboarding
  introStep: number;
  emailMode: 'signup' | 'signin';
  msgs: Msg[];
  scriptIdx: number;
  areaIdx: number;
  typing: boolean;
  listening: boolean;
  intakeDone: boolean;
  affirmations: AffirmationDTO[];
  reworded: Record<number, boolean>;
  edits: Record<number, string>;
  reviewIndex: number;
  // schedule
  schedPlan: 'prime' | 'custom';
  freq: number;
  awStart: number; awEnd: number; qStart: number; qEnd: number;
  // paywall / creation
  payPlan: 'annual' | 'monthly';
  voiceSel: 'aria' | 'james' | 'own' | null;
  recState: 'idle' | 'recording' | 'done';
  /**
   * Per-affirmation voice recordings, keyed by affirmation id (NOT index —
   * indexes shift when affirmations are added or reordered). Missing = that
   * affirmation plays in the preset AI voice.
   */
  voiceRecordings: Record<string, string>;
  /** User chose "record in my own voice later" — Home surfaces the prompt. */
  recordLater: boolean;
  profilePhotoUri: string | null;
  // daily practice
  userName: string;
  welcome: boolean; // day-one banner on Home, set when entering from creation
  /**
   * Every experience, by day and session slot, keyed by affirmation ID.
   *
   * Replaced `homeReadDone: number[]` (Sept 17). That array held INDEXES, was
   * memory-only, and was never reset — so "today's ring" really meant "since
   * this launch", it never rolled over at midnight, and editing the set
   * reassigned which affirmations counted as done. `streakDays` was a literal
   * `12` that nothing ever wrote.
   */
  dayLog: DayLog;
  /**
   * Which VISIT to the app we're on. Bumped on launch and every time the app
   * returns to the foreground. Deliberately NOT persisted — a cold start is a
   * new visit by definition, so there's nothing to restore.
   */
  visitSeq: number;
  /**
   * The track this visit is filing sessions into. Held so repeated sessions in
   * ONE sitting stay on one track (4 laps = ×4), while a new visit gets a
   * fresh track. Invalidated when the visit changes, the day rolls over, or
   * the clock moves into a different slot.
   */
  slotClaim: { date: string; visitSeq: number; clockSlot: number; slot: number } | null;
  movieWatched: number[];
  audioSpeed: number;
  /** Ring-completion chimes (and their haptics) silenced by the user. */
  chimesMuted: boolean;
  // social (design scope — mock-backed until social backend lands)
  feedAffirmed: Record<number, boolean>;
  shareSel: Record<string, boolean>;
  /**
   * WHO sees each affirmation, keyed by affirmation ID (Oct 13). Absent = all
   * friends, the default; an array = only those friends. `shareSel` still says
   * WHAT is shared. Ids, not indexes — indexes shift when the set changes.
   */
  shareAudience: Record<string, string[]>;
  /**
   * Light / Dark / follow the phone (Nov 6). Persisted under
   * `twoplus_appearance`. `appearanceLoaded` gates the first paint so a dark
   * user never sees a flash of the light theme on launch.
   */
  appearance: Appearance;
  appearanceLoaded: boolean;
  setAppearance: (a: Appearance) => void;
  // actions
  set: (partial: Partial<State>) => void;
  setProfilePhoto: (uri: string | null) => void;
  setVoiceRecording: (affirmationId: string, uri: string | null) => void;
  addMsg: (m: Msg) => void;
  /** Log one experience into the current day + track, and persist it. */
  logExperience: (
    affirmationId: string,
    slot: number,
    affCount: number,
    claim?: { clockSlot: number },
  ) => void;
  /** App launched or came back to the foreground — the next session is a new track. */
  beginVisit: () => void;
  /** Replace the log after merging server history in. */
  setDayLog: (log: DayLog) => void;
  setSpeed: (v: number) => Promise<void>;
  setChimesMuted: (v: boolean) => void;
  /**
   * The ONLY way screens should change the schedule (Oct 1). Persists it, and
   * when the session count changes, re-files the log onto the new slots so no
   * practice already done today drops out of the rings.
   */
  setSchedule: (patch: ScheduleFields) => void;
  hydrate: () => Promise<void>;
}

export const useStore = create<State>((set, get) => ({
  introStep: 0,
  emailMode: 'signup',
  msgs: [],
  scriptIdx: 0,
  areaIdx: 0,
  typing: false,
  listening: false,
  intakeDone: false,
  affirmations: [],
  reworded: {},
  edits: {},
  reviewIndex: 0,
  schedPlan: 'prime',
  freq: 6,
  awStart: 7, awEnd: 22, qStart: 22, qEnd: 7,
  payPlan: 'annual',
  voiceSel: null,
  voiceRecordings: {},
  recordLater: false,
  recState: 'idle',
  profilePhotoUri: null,
  userName: 'Trevor',
  welcome: false,
  dayLog: {},
  visitSeq: 0,
  slotClaim: null,
  movieWatched: [],
  audioSpeed: 1,
  chimesMuted: false,
  feedAffirmed: {},
  shareSel: {},
  shareAudience: {},
  // System by default (Nov 6): Trevor's phone was in dark mode and the app
  // stayed light, because Light was the default until he found the setting.
  // Anyone who explicitly picked Light or Dark keeps it — that's stored.
  appearance: 'system',
  appearanceLoaded: false,
  setAppearance: (a) => {
    set({ appearance: a });
    AsyncStorage.setItem(APPEARANCE_KEY, a).catch(() => {});
  },

  set: (partial) => set(partial),

  /**
   * Sets + persists the profile photo. State holds the ABSOLUTE uri (that's
   * what <Image> wants); storage holds only the BASENAME.
   *
   * Storing the absolute path is what made the photo vanish on restart: on iOS
   * the container UUID inside `file:///var/mobile/Containers/Data/Application/
   * <UUID>/Documents/…` changes on app update or reinstall, so a perfectly good
   * file became unreachable through a saved string. The name is stable; the
   * directory is rebuilt at read time (Trevor, Sept 14).
   */
  setProfilePhoto: (uri) => {
    set({ profilePhotoUri: uri });
    if (uri) AsyncStorage.setItem('twoplus_profile_photo', photoNameFrom(uri)).catch(() => {});
    else AsyncStorage.removeItem('twoplus_profile_photo').catch(() => {});
  },

  /** Save (or clear with null) one affirmation's recording; persists the map. */
  setVoiceRecording: (affirmationId, uri) => {
    const next = { ...get().voiceRecordings };
    if (uri) next[affirmationId] = uri;
    else delete next[affirmationId];
    set({ voiceRecordings: next });
    AsyncStorage.setItem('twoplus_voice_recordings', JSON.stringify(next)).catch(() => {});
  },

  addMsg: (m) => set({ msgs: [...get().msgs, m] }),

  /**
   * The single write path for tracking. Idempotent per (day, slot, affirmation)
   * WITHIN a pass, so scrubbing back over a statement can't inflate that pass —
   * but a genuine second lap opens a new pass and does count (Sept 22).
   * Pruned on write — an unbounded log would grow forever in AsyncStorage.
   *
   * `affCount` has to come from the caller: the model needs to know how long a
   * full pass is before it can tell whether this experience closed one.
   */
  logExperience: (affirmationId, slot, affCount, claim) => {
    const date = dayKey();
    const next = pruneLog(withExperience(get().dayLog, affirmationId, { date, slot, affCount }));
    // Pin this visit to the track it just started, so every repeat in the same
    // sitting lands on it rather than spilling into the next one.
    const patch = claim
      ? { slotClaim: { date, visitSeq: get().visitSeq, clockSlot: claim.clockSlot, slot } }
      : {};
    set({ dayLog: next, ...patch });
    AsyncStorage.setItem('twoplus_day_log', JSON.stringify(next)).catch(() => {});
  },

  /**
   * A new visit releases the claimed track, so the next session picks a fresh
   * one. The log is untouched — this only affects where the NEXT session goes.
   */
  beginVisit: () => set({ visitSeq: get().visitSeq + 1, slotClaim: null }),

  setDayLog: (log) => {
    const next = pruneLog(log);
    set({ dayLog: next });
    AsyncStorage.setItem('twoplus_day_log', JSON.stringify(next)).catch(() => {});
  },

  setSpeed: async (v) => {
    const clamped = Math.round(Math.min(2.5, Math.max(0.5, v)) * 100) / 100;
    set({ audioSpeed: clamped });
    await AsyncStorage.setItem('twoplus_audio_speed', String(clamped));
  },

  /** Persisted, and pushed into sfx immediately so the very next chime obeys. */
  setChimesMuted: (v) => {
    set({ chimesMuted: v });
    setChimesMuted(v);
    AsyncStorage.setItem('twoplus_chimes_muted', v ? '1' : '0').catch(() => {});
  },

  setSchedule: (patch) => {
    const s = get();
    const next = {
      schedPlan: patch.schedPlan ?? s.schedPlan,
      freq: Math.min(12, Math.max(1, Math.round(patch.freq ?? s.freq))),
      awStart: patch.awStart ?? s.awStart,
      awEnd: patch.awEnd ?? s.awEnd,
    };
    if (next.awEnd <= next.awStart) return;
    // Quiet hours ride along as the window's complement (Sept 14).
    const update: Partial<State> = { ...next, qStart: next.awEnd, qEnd: next.awStart };
    const before = perDayFor(s.schedPlan, s.freq);
    const after = perDayFor(next.schedPlan, next.freq);
    if (after !== before) {
      // Slot indexes now mean something different, so the visit's claimed
      // track is meaningless — let the next session pick afresh.
      update.slotClaim = null;
      if (after < before) {
        const dayLog = refileLog(s.dayLog, after, affSet(s.affirmations).length || 1);
        update.dayLog = dayLog;
        AsyncStorage.setItem('twoplus_day_log', JSON.stringify(dayLog)).catch(() => {});
      }
    }
    set(update);
    AsyncStorage.setItem(SCHEDULE_KEY, JSON.stringify(next)).catch(() => {});
  },

  hydrate: async () => {
    // First, and on its own: the launch screen waits on this one read.
    try {
      const ap = await AsyncStorage.getItem(APPEARANCE_KEY);
      if (ap === 'light' || ap === 'dark' || ap === 'system') set({ appearance: ap });
    } catch { /* default light */ }
    set({ appearanceLoaded: true });

    // Second, so Home has the set before the network does. Only fills an EMPTY
    // store: if the live fetch already landed, it's newer than this cache.
    try {
      const raw = await AsyncStorage.getItem(AFFS_KEY);
      const cached = raw ? (JSON.parse(raw) as AffirmationDTO[]) : null;
      if (Array.isArray(cached) && cached.length && cached.every(a => a && typeof a.id === 'string' && typeof a.statement === 'string')
        && get().affirmations.length === 0) {
        set({ affirmations: cached });
      }
    } catch { /* corrupt cache: the live load fills it */ }

    // Before this (Oct 1) the schedule lived in memory only, so a Custom
    // cadence chosen in onboarding reverted to Prime 5× on the next launch.
    const sched = await AsyncStorage.getItem(SCHEDULE_KEY);
    if (sched) {
      try {
        const v = JSON.parse(sched) as Record<string, unknown>;
        const num = (x: unknown, lo: number, hi: number) =>
          typeof x === 'number' && x >= lo && x <= hi ? Math.round(x) : undefined;
        const awStart = num(v.awStart, 0, 23), awEnd = num(v.awEnd, 0, 23), freq = num(v.freq, 1, 12);
        const patch: Partial<State> = {};
        if (v.schedPlan === 'prime' || v.schedPlan === 'custom') patch.schedPlan = v.schedPlan;
        if (freq !== undefined) patch.freq = freq;
        if (awStart !== undefined && awEnd !== undefined && awEnd > awStart) {
          Object.assign(patch, { awStart, awEnd, qStart: awEnd, qEnd: awStart });
        }
        set(patch);
      } catch { /* corrupt: keep defaults */ }
    }
    const sp = await AsyncStorage.getItem('twoplus_audio_speed');
    if (sp) {
      const v = parseFloat(sp);
      if (!isNaN(v) && v >= 0.5 && v <= 2.5) set({ audioSpeed: v });
    }
    // Stored value is a basename. Legacy installs hold a full absolute path —
    // photoNameFrom() reduces both to the same thing, so old entries migrate on
    // first launch with no separate migration step. The existence check is what
    // stops a purged or never-copied cache file from leaving a broken <Image>.
    // Tracking survives relaunch now — this is what makes a streak possible.
    const log = await AsyncStorage.getItem('twoplus_day_log');
    if (log) {
      // migrateLog upgrades the pre-Sept-22 shape (slot → id[]) to passes, so
      // an existing install keeps its history instead of resetting to zero.
      try { set({ dayLog: pruneLog(migrateLog(JSON.parse(log))) }); } catch { /* corrupt: start clean */ }
    }

    // sfx keeps its own module-level flag; hydrate is what syncs it on launch.
    const cm = await AsyncStorage.getItem('twoplus_chimes_muted');
    if (cm === '1') { set({ chimesMuted: true }); setChimesMuted(true); }

    const photo = await AsyncStorage.getItem('twoplus_profile_photo');
    if (photo) {
      const name = photoNameFrom(photo);
      if (await photoExists(name)) {
        const uri = resolvePhotoName(name);
        set({ profilePhotoUri: uri });
        if (photo !== name) AsyncStorage.setItem('twoplus_profile_photo', name).catch(() => {});
      } else {
        AsyncStorage.removeItem('twoplus_profile_photo').catch(() => {});
      }
    }
    const rec = await AsyncStorage.getItem('twoplus_voice_recordings');
    if (rec) {
      try { set({ voiceRecordings: JSON.parse(rec) as Record<string, string> }); } catch { /* corrupt map: start clean */ }
    }
  },
}));

/**
 * The affirmation set actually shown to the user. The store is empty until
 * onboarding populates it — signing straight in lands on Home with nothing — so
 * screens fall back to the design mock. Every screen MUST derive counts from
 * this, not from `state.affirmations`, or UI keyed on "how many affirmations
 * are there" silently disappears for signed-in users (the record-all prompt
 * did exactly that, Sept 11).
 */
export function affSet(affirmations: AffirmationDTO[]): AffirmationDTO[] {
  return affirmations.length ? affirmations : MOCK_AFFS;
}

/** Text for affirmation i respecting edits > reword > original (design's currentAff). */
export function affText(s: Pick<State, 'affirmations' | 'edits' | 'reworded'>, i: number): string {
  const a = s.affirmations[i];
  if (!a) return '';
  return s.edits[i] ?? (s.reworded[i] ? a.alt : a.statement);
}

/*
  Persist every REAL set the store holds, whoever put it there (Home's load,
  BuildScreen after generation, an edit). The mock is never cached — it has no
  recordings, and caching it would re-create the Oct 18 "dead Player" on every
  launch — and neither is an empty set: clearing goes through
  clearCachedAffirmations() so it can only happen on purpose.
*/
useStore.subscribe((s, prev) => {
  if (s.affirmations === prev.affirmations) return;
  if (!s.affirmations.length || s.affirmations === MOCK_AFFS) return;
  AsyncStorage.setItem(AFFS_KEY, JSON.stringify(s.affirmations)).catch(() => {});
});

/** Sign-out: one account's statements must never paint for the next. */
export function clearCachedAffirmations(): void {
  useStore.setState({ affirmations: [] });
  AsyncStorage.removeItem(AFFS_KEY).catch(() => {});
}
