import React, { useEffect, useRef, useState } from 'react';
import { View, Text, Pressable, ScrollView, TextInput } from 'react-native';
import Animated, {
  Easing, Extrapolation, FadeIn, FadeInUp, interpolate, interpolateColor,
  useAnimatedStyle, useSharedValue, withDelay, withSequence, withTiming,
} from 'react-native-reanimated';
import Svg, { Circle, Path } from 'react-native-svg';
import { useNavigation } from '@react-navigation/native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import type { RootStackParamList } from '../App';
import { areaAccent, colors, fonts, BAR_RADIUS } from '../theme';
import { Mono, Serif } from '../components/ui';
import {
  BellIcon, ChevronDownIcon, DoneMark, FlameIcon,
  MicIcon, PencilIcon, PlayFill, XIcon,
} from '../components/brandIcons';
import { DancingBars } from '../components/AnimatedBars';
import { TAB_BAR_TOTAL_H } from '../components/GlassTabBar';
import { makeSlotResolver, useTracking } from '../tracking/useTracking';
import { perDayFor } from '../tracking/sessions';
import { loadExperienceLog, mergeLogs } from '../api/sessionsRepo';
import { CelebStar, Confetti } from '../components/Celebration';
import { affSet, affText, useStore } from '../store';
import { useAudioSession } from '../audio/AudioSession';
import { isLiveMode, supabase } from '../api/supabase';
import { loadAffirmations, updateAffirmationText } from '../api/affirmationsRepo';
import { MOCK_AFFS } from '../api/mockData';
import { NOTIFS } from '../api/socialMock';
import SocialAvatar from '../components/Avatar';
import { playCelebrationLarge, playCelebrationSmall } from '../audio/sfx';

const AI_SPARK_PATH = 'M7 1v12M1 7h12M2.8 2.8l8.4 8.4M11.2 2.8l-8.4 8.4';

/**
 * Both stat cards celebrate TOGETHER (Trevor, Sept 22 — supersedes the Sept 20
 * left-then-right stagger). One moment, one chime: two identical chimes fired
 * at the same instant aren't a chord, they're one louder chime plus a doubled
 * haptic, so the second is dropped rather than layered.
 */
const STAT_CELEB_HOLD_MS = 1150;

/**
 * Beat between the Player dismissing itself and the stat cards popping.
 *
 * The stack transition off the Player runs ~400ms (`animationDuration` in
 * App.tsx). Without this the celebration fires while Home is still sliding in,
 * so the user arrives to cards that have already finished animating. Matched to
 * the transition rather than guessed.
 */
const STAT_CELEB_ENTER_DELAY_MS = 420;

/** How long a stat takes to count up to its new value. */
const STAT_ROLL_MS = 620;
const ROLL_TICK_MS = 40;

/**
 * `live` — mirror the real value (normal browsing).
 * `frozen` — keep showing the pre-session value, even though the real one has
 *   already moved. This is what makes a rollover possible at all: by the time
 *   Home is on screen the numbers have long since updated, so without holding
 *   them there is nothing left to animate.
 * `rolling` — count up from the held value to the real one.
 */
type RollPhase = 'live' | 'frozen' | 'rolling';

/**
 * Roll progress, 0 (holding the old values) → 1 (showing the new ones).
 *
 * Lifted to the screen rather than kept inside a number component so the ring
 * DOTS advance in step with the digits — two separate animations of the same
 * count drifting apart is worse than no animation at all.
 *
 * Driven by an interval over JS state rather than Reanimated, because what's
 * being animated is TEXT CONTENT that has to be re-rendered at each step, not
 * a style property; worklets can't rewrite children. 25fps is ample for a
 * two-digit counter.
 */
function useRollProgress(phase: RollPhase): number {
  const [t, setT] = useState(1);

  useEffect(() => {
    if (phase === 'live') { setT(1); return; }
    if (phase === 'frozen') { setT(0); return; }
    const startedAt = Date.now();
    const id = setInterval(() => {
      const p = Math.min(1, (Date.now() - startedAt) / STAT_ROLL_MS);
      setT(p);
      if (p >= 1) clearInterval(id);
    }, ROLL_TICK_MS);
    return () => clearInterval(id);
  }, [phase]);

  // Ease-out cubic: quick off the mark, settling onto the final number rather
  // than arriving at full speed.
  return 1 - Math.pow(1 - t, 3);
}

/**
 * A stat card that reacts when its number changes.
 *
 * The pop is deliberately small — 5% and a gold border flash. These cards are
 * read at a glance while the eye is elsewhere on the screen, so the job is to
 * pull attention, not to perform. Gold is correct here under the brand rule:
 * this IS an achievement moment.
 */
function StatCard({ celebrating, children }: { celebrating: boolean; children: React.ReactNode }) {
  const pop = useSharedValue(0);
  useEffect(() => {
    if (!celebrating) return;
    pop.value = withSequence(
      withTiming(1, { duration: 240, easing: Easing.out(Easing.back(2.2)) }),
      withTiming(0, { duration: 620, easing: Easing.out(Easing.quad) }),
    );
  }, [celebrating, pop]);

  const style = useAnimatedStyle(() => ({
    transform: [{ scale: 1 + pop.value * 0.05 }],
    borderColor: interpolateColor(pop.value, [0, 1], [colors.border, colors.gold]),
    shadowOpacity: pop.value * 0.18,
  }));

  return (
    <Animated.View style={[{
      flex: 1, backgroundColor: colors.white, borderWidth: 1, borderRadius: 20, padding: 18,
      shadowColor: colors.gold, shadowRadius: 14, shadowOffset: { width: 0, height: 4 },
    }, style]}>
      {children}
      {celebrating && (
        <View pointerEvents="none" style={{ position: 'absolute', top: -10, right: 14 }}>
          <CelebStar size={18} durMs={1000} />
        </View>
      )}
    </Animated.View>
  );
}

/** A function so it follows dark mode — see theme.ts `colors`. */
const notifAv = () => [
  { bg: colors.teal, ink: colors.cream }, { bg: colors.chip, ink: colors.ink },
  { bg: colors.gold, ink: colors.onGold }, { bg: colors.tealDeep, ink: colors.cream },
  { bg: colors.sand, ink: colors.ink },
];

/**
 * Notification badge glyphs — design paths for encouragement / connection
 * request. The comment glyph went with the Feed's comment thread (Sept 11).
 */
function NotifBadge({ type }: { type: string }) {
  if (type === 'like') return (
    <Svg width={10} height={10} viewBox="0 0 24 24" fill={colors.onGold}>
      <Path d="M12 21s-7.5-4.7-10-9.2C.5 8 2.5 4.5 6 4.5c2.1 0 3.6 1.1 4.5 2.6h3c.9-1.5 2.4-2.6 4.5-2.6 3.5 0 5.5 3.5 4 7.3C19.5 16.3 12 21 12 21z" />
    </Svg>
  );
  return (
    <Svg width={10} height={10} viewBox="0 0 24 24" fill="none" stroke={colors.cream} strokeWidth={2.4} strokeLinecap="round">
      <Path d="M15 20v-1.5a4 4 0 0 0-4-4H5.5a4 4 0 0 0-4 4V20M8 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM19 6v6M22 9h-6" />
    </Svg>
  );
}

const RING_R = 9;
const RING_C = 2 * Math.PI * RING_R;

/** Module-scoped: resets only when the JS bundle reloads, i.e. once per app session. */
let streakCelebFired = false;

/** Small progress ring (design's per-affirmation ring + rings-today segments). */
function Ring({ size, frac, stroke = colors.teal, track = colors.border, width = 3, fill = 'none' }: {
  size: number; frac?: number; stroke?: string; track?: string; width?: number; fill?: string;
}) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24">
      <Circle cx={12} cy={12} r={RING_R} fill={fill} stroke={track} strokeWidth={width} />
      {frac !== undefined && (
        <Circle
          cx={12} cy={12} r={RING_R} fill="none" stroke={stroke} strokeWidth={width} strokeLinecap="round"
          strokeDasharray={`${(RING_C * frac).toFixed(1)} ${(RING_C * (1 - frac)).toFixed(1)}`}
          transform="rotate(-90 12 12)"
        />
      )}
    </Svg>
  );
}

const greeting = () => {
  const h = new Date().getHours();
  return h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening';
};

/** Backoff for a failed affirmations load; a new visit starts the ladder again. */
const LOAD_RETRY_MS = [1500, 4000, 10000];
/**
 * Has this app process fetched the set from Supabase yet? (Dec 13.) The store
 * now hydrates from an on-device cache so Home paints instantly, which means
 * "store is non-empty" no longer implies "store is current" — Home still
 * fetches once per launch and replaces the cache with what Postgres holds.
 */
let freshThisLaunch = false;

/**
 * Home (design section 9). Affirmation rows are tracked sessions: audio or an
 * explicit ring-tap completes a card; the full set triggers the big celebration
 * + mood check-in. Browsing the list itself is untracked.
 *
 * The mind-movie layer (per-card video, the full-movie tile) was removed here
 * for v1 on Sept 11 — see the deferred list in Confluence §4. Recording lives
 * with editing now: the mic beside "YOUR AFFIRMATIONS" records the whole set,
 * and each row's recorder sits in the edit view.
 */
export default function HomeScreen() {
  const nav = useNavigation<NativeStackNavigationProp<RootStackParamList>>();
  const store = useStore();
  const { affirmations, userName, welcome, edits, voiceRecordings, set } = store;
  // Rings, streak and the week are real as of Sept 17 — see tracking/sessions.ts.
  const track = useTracking();
  const streakDays = track.streakDays;

  const [expanded, setExpanded] = useState(-1);
  const [streakCeleb, setStreakCeleb] = useState(false);
  const [editing, setEditing] = useState(false);
  const [drafts, setDrafts] = useState<string[]>([]);
  const [notifOpen, setNotifOpen] = useState(false);
  const [notifSeen, setNotifSeen] = useState(false);
  const [notifAccepted, setNotifAccepted] = useState<Record<number, boolean>>({});
  /** Declined requests leave the sheet — a two-way model needs a real "no". */
  const [notifDeclined, setNotifDeclined] = useState<Record<number, boolean>>({});
  const insets = useSafeAreaInsets();

  const affs = affSet(affirmations);
  // Voice coverage drives the record-all prompt. MUST count against `affs`, not
  // the store array: signing in without running onboarding leaves the store
  // empty and Home falls back to the mock, which made the prompt never render.
  const recordedCount = affs.filter(a => voiceRecordings[a.id]).length;
  const unrecordedCount = Math.max(0, affs.length - recordedCount);
  // Real set first: signed-in users load their persisted affirmations. Only
  // fall back to the design mock when there's genuinely nothing to show (mock
  // mode, signed out, or an account that hasn't finished onboarding).
  /*
    A FAILED load must never become the mock set (Oct 18). This used to write
    MOCK_AFFS on any empty result, then never look again because the store
    was "full" — so one 401 during a token refresh left Trevor on the design
    placeholders (ids a1..a8, no recordings) for the rest of the app session,
    and the Player had nothing to play: "No recordings yet", dead play button.

    Now: on failure keep trying (RETRY_MS), and re-check on every visit — app
    launch or return to foreground — while the store is empty or still holds
    the mock in live mode. The mock is only stored when the account is
    genuinely empty or signed out, as before.
  */
  const visitSeq = useStore(s => s.visitSeq);
  /*
    Reload the moment auth recovers (Dec 13). An expired token whose refresh
    fails (Supabase's edge returned 526 for ~2 min) leaves no usable session,
    and nothing about that changes until supabase-js's own retry lands — which
    emits TOKEN_REFRESHED. Re-running the load on that event heals Home in the
    same visit instead of waiting for the next app foreground.
  */
  const [authTick, setAuthTick] = useState(0);
  useEffect(() => {
    if (!isLiveMode) return;
    const { data } = supabase().auth.onAuthStateChange(event => {
      if (event === 'TOKEN_REFRESHED' || event === 'SIGNED_IN') setAuthTick(t => t + 1);
    });
    return () => data.subscription.unsubscribe();
  }, []);
  useEffect(() => {
    const cur = useStore.getState().affirmations;
    const needsReal = cur.length === 0 || (isLiveMode && (cur === MOCK_AFFS || !freshThisLaunch));
    if (!needsReal) return;
    if (!isLiveMode) { set({ affirmations: MOCK_AFFS }); return; }
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const attempt = async (n: number) => {
      const saved = await loadAffirmations();
      if (!alive) return;
      if (saved === null) {
        // Past the schedule, keep trying at the last interval for as long as
        // Home is mounted: an outage can outlast any fixed list (Dec 13 ran ~2
        // min), and a Home with no affirmations is never an acceptable rest.
        const wait = LOAD_RETRY_MS[Math.min(n, LOAD_RETRY_MS.length - 1)];
        timer = setTimeout(() => void attempt(n + 1), wait);
        return;
      }
      freshThisLaunch = true;
      // Same set as the cache? Leave the store alone: a new array reference
      // would make the audio session re-resolve every source for nothing.
      if (saved.length) {
        const now = useStore.getState().affirmations;
        if (JSON.stringify(now) !== JSON.stringify(saved)) set({ affirmations: saved });
      }
      else if (useStore.getState().affirmations.length === 0) set({ affirmations: MOCK_AFFS });
    };
    void attempt(0);
    return () => { alive = false; if (timer) clearTimeout(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visitSeq, authTick]);

  /**
   * Pull experience history down once per launch and merge it into the local
   * log. Local wins nothing and loses nothing — the merge is a union — so an
   * event recorded offline survives, and a fresh install or a second device
   * gets its streak back instead of starting from zero.
   */
  useEffect(() => {
    if (!isLiveMode) return;
    let alive = true;
    (async () => {
      const s = useStore.getState();
      const perDay = perDayFor(s.schedPlan, s.freq);
      const remote = await loadExperienceLog(
        400,
        makeSlotResolver(perDay, s.awStart, s.awEnd),
        affSet(s.affirmations).length || 1,
      );
      if (!alive || !remote) return;
      useStore.getState().setDayLog(mergeLogs(useStore.getState().dayLog, remote));
    })();
    return () => { alive = false; };
  }, []);

  // Streak pill pop — design: chipPop 0.8s bezier(0.34,1.56,0.64,1) 0.3s both.
  const pillT = useSharedValue(1);
  useEffect(() => {
    if (!streakCeleb) return;
    pillT.value = 0;
    pillT.value = withDelay(300, withTiming(1, { duration: 800, easing: Easing.bezier(0.34, 1.56, 0.64, 1) }));
  }, [streakCeleb, pillT]);
  const pillStyle = useAnimatedStyle(() => ({
    opacity: interpolate(pillT.value, [0, 0.6], [0, 1], Extrapolation.CLAMP),
    transform: [{ scale: interpolate(pillT.value, [0, 0.6, 1], [0.5, 1.1, 1], Extrapolation.CLAMP) }],
  }));

  // Streak confetti on the first Home landing of each app session (per Trevor, July 13 —
  // session-scoped, not day-scoped; tabbing away and back does NOT re-fire).
  useEffect(() => {
    if (streakCelebFired) return;
    streakCelebFired = true;
    let alive = true;
    setTimeout(() => { if (alive) { setStreakCeleb(true); playCelebrationLarge(); } }, 400);
    setTimeout(() => { if (alive) setStreakCeleb(false); }, 4600);
    return () => { alive = false; };
  }, []);

  /**
   * The SHARED app-level session (Sept 12) — not a second queue. Two queues
   * would each own an expo-audio player and play over each other, and a local
   * one would die the moment the user navigated away.
   */
  const queue = useAudioSession();
  const audioIdx = queue.index;
  const audioPlaying = queue.playing;
  const celebIdx = queue.celebIndex;
  const cardFrac = queue.duration > 0 ? Math.min(1, queue.position / queue.duration) : 0;

  /**
   * Reading path (restored Sept 12): tapping an expanded card's ring marks that
   * affirmation experienced — star + chime — then opens the next unread one and
   * closes this one, so the whole set can be read straight through. Reading all
   * of them consecutively closes the last ring, which fires the big celebration
   * exactly like listening through does.
   */
  const markRead = (i: number) => {
    queue.completeAffirmation(i, 'read');
    const doneAfter = [...track.currentDoneIdx, i];
    const unread = (from: number) => affs.findIndex((_, j) => j >= from && !doneAfter.includes(j));
    const next = unread(i + 1) >= 0 ? unread(i + 1) : unread(0);
    setExpanded(next);
  };


  const startEdit = () => {
    if (editing) { setEditing(false); return; }
    queue.close();
    setExpanded(-1);
    setDrafts(affs.map((_, i) => affText(store, i)));
    setEditing(true);
  };

  const saveEdit = () => {
    const ne = { ...edits };
    drafts.forEach((t, i) => {
      const v = (t || '').trim();
      if (!v) return;
      ne[i] = v;
      // Edits are the user's own words — persist them so a relaunch keeps them.
      const id = affs[i]?.id;
      if (id) void updateAffirmationText(id, v);
    });
    set({ edits: ne });
    setEditing(false);
  };

  /**
   * Progress through the CURRENT session — resets when the clock crosses into
   * the next scheduled slot, and at midnight. Was `homeReadDone.length`, which
   * never reset and so meant "since this launch".
   */
  const readCount = track.currentDoneIdx.length;

  // Real counts now (Sept 17). `ringsDone` was literally `Math.min(4, …)` — it
  // always rendered "4/5" no matter what the user had done.
  const dailyRings = track.perDay;
  const ringsDone = track.today.ringsClosed;
  // (The ring-dot helpers live further down, with the roll they read from.)

  /**
   * Week sparkline, NEWEST → OLDEST: today is the leftmost bar (Trevor, Sept
   * 22). `track.week` stays chronological because `weekPct` and the paused-day
   * scan depend on that order — the flip is display-only, and ProgressScreen's
   * chart does the same thing. Keep the two in step.
   *
   * Bars are scaled to the tallest day so a quiet week still reads as a shape
   * rather than a flat line; a day with nothing keeps a 4pt stub so the column
   * is visibly empty, not missing.
   */
  const weekPcts = track.week.map(d => d.dayPct).reverse();
  const peak = Math.max(...weekPcts, 0.01);
  const weekHeights = weekPcts.map(p => (p <= 0 ? 4 : Math.max(6, Math.round((p / peak) * 26))));

  /**
   * Stat celebration (Trevor, Sept 20).
   *
   * Fires whenever a SESSION closes — which covers both routes into it, the
   * Home reader flow and the play-all Player, because both land in the same
   * `ringsClosed` count rather than in any one screen's state.
   *
   * Two stages so it can't collide with the full-screen `SessionCeleb`, which
   * owns the screen for ~4s: stage one only marks that a celebration is OWED,
   * stage two runs it once the overlay is gone.
   *
   * That gating is also the whole hand-off for the Player's auto-close (Trevor,
   * Sept 22). The Player shows itself out when `SessionCeleb` finishes, and the
   * same dismissal clears `bigCeleb` — so stage two fires exactly as Home comes
   * into view, without either side knowing about the other. `App.tsx` does the
   * navigating; nothing here needs to care which screen the session ended on.
   */
  const [statCeleb, setStatCeleb] = useState(false);
  const [statCelebOwed, setStatCelebOwed] = useState(false);
  const prevRings = useRef<number | null>(null);
  const prevWeek = useRef(track.weekPct);
  /**
   * The values as they were BEFORE this session closed — what the cards keep
   * showing until the roll (Trevor, Sept 22: "I visibly see the stats rolling
   * over to the updated stats").
   *
   * Captured here rather than inside the card, because by the time any render
   * could notice, `track` already holds the new numbers. This effect is the one
   * place that still has the old ones: `prevRings`/`prevWeek` hold the previous
   * run's values, and the increase is exactly what triggers it.
   */
  const [rollFrom, setRollFrom] = useState<{ rings: number; week: number } | null>(null);

  useEffect(() => {
    const rings = track.today.ringsClosed;
    // First render establishes the baseline — opening the app on a day with
    // sessions already banked must not throw a celebration for old work.
    if (prevRings.current === null) {
      prevRings.current = rings;
      prevWeek.current = track.weekPct;
      return;
    }
    if (rings > prevRings.current) {
      setRollFrom({ rings: prevRings.current, week: prevWeek.current });
      setStatCelebOwed(true);
    }
    prevRings.current = rings;
    prevWeek.current = track.weekPct;
  }, [track.today.ringsClosed, track.weekPct]);

  /*
    The celebration's timers live in a REF, not in this effect's cleanup
    (Trevor, Dec 5: "I just did the second session and Home did not update").

    They used to be cleared by the effect's own cleanup — but the effect's
    first act is `setStatCelebOwed(false)`, which changes one of its own deps,
    so React immediately re-ran it and ran the cleanup FIRST, cancelling all
    three timers before any could fire. The count-up never played and, worse,
    `setRollFrom(null)` never ran: the cards stayed frozen on the pre-session
    numbers (1/2, 28%) while Progress showed the truth (2/2, 29%), until Home
    was rebuilt. Reproduced in isolation before fixing.

    Now a timer is only cancelled when a NEWER celebration replaces it, or when
    Home unmounts — never by its own state change.
  */
  const statCelebTimers = useRef<ReturnType<typeof setTimeout>[]>([]);
  useEffect(() => () => statCelebTimers.current.forEach(clearTimeout), []);

  useEffect(() => {
    if (!statCelebOwed || queue.bigCeleb) return;
    setStatCelebOwed(false);
    statCelebTimers.current.forEach(clearTimeout);
    statCelebTimers.current = [
      // Both cards at once, one chime for the pair. The chime carries the haptic
      // with it (sfx.playSfx), so the buzz lands once too. The chime fires on the
      // same tick the numbers start moving, so the sound IS the rollover.
      setTimeout(() => { setStatCeleb(true); playCelebrationSmall(); }, STAT_CELEB_ENTER_DELAY_MS),
      setTimeout(() => setStatCeleb(false), STAT_CELEB_ENTER_DELAY_MS + STAT_CELEB_HOLD_MS),
      // Release the held values only after the roll has landed, so the cards
      // never snap to the new number before the animation gets to it.
      setTimeout(() => setRollFrom(null), STAT_CELEB_ENTER_DELAY_MS + STAT_ROLL_MS + 80),
    ];
  }, [statCelebOwed, queue.bigCeleb]);

  /** live → frozen at the old number → rolling up to the new one. */
  const rollPhase: RollPhase = statCeleb ? 'rolling' : rollFrom ? 'frozen' : 'live';
  const rollT = useRollProgress(rollPhase);
  const rolled = (from: number, to: number) => Math.round(from + (to - from) * rollT);
  // What the cards actually render. Identical to the real values except during
  // the hold-and-roll, so nothing else on the screen has to know about this.
  const ringsShown = rolled(rollFrom?.rings ?? ringsDone, ringsDone);
  const weekShown = rolled(rollFrom?.week ?? track.weekPct, track.weekPct);

  // Dots read the ROLLED count so they fill in step with the digits. Every
  // closed ring reads the same (Trevor, Sept 11) — the 2nd used to render
  // terracotta for "done but out of alignment", and alignment is out of v1.
  const ringStroke = (i: number) => (i < ringsShown ? colors.teal : colors.border);
  const ringFill = (i: number) => (i < ringsShown ? colors.tealWash : 'none');

  const dateLabel = new Date().toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' });

  return (
    <Animated.View entering={FadeIn.duration(400)} style={{ flex: 1, backgroundColor: colors.cream }}>
      {/* frozen header — everything above the greeting stays pinned on scroll (Trevor, July 13) */}
      <View style={{ paddingTop: 64, paddingHorizontal: 22, paddingBottom: 8, backgroundColor: colors.cream }}>
        {/* day-one welcome banner */}
        {welcome && (
          <Animated.View entering={FadeInUp.duration(500)} style={{
            backgroundColor: colors.aiTint, borderRadius: 16, padding: 14, paddingHorizontal: 16,
            flexDirection: 'row', alignItems: 'flex-start', gap: 10, marginBottom: 18,
          }}>
            <Svg width={14} height={14} viewBox="0 0 14 14" fill="none" stroke={colors.tealDeep} strokeWidth={1.5} strokeLinecap="round" style={{ marginTop: 3 }}>
              <Path d={AI_SPARK_PATH} />
            </Svg>
            <Text style={{ flex: 1, fontFamily: fonts.sans, fontSize: 14, color: colors.tealDeep, lineHeight: 20 }}>
              Your practice starts now — first affirmation arrives at <Mono size={13.5} color={colors.tealDeep}>12:00</Mono>.
            </Text>
            <Pressable onPress={() => set({ welcome: false })} hitSlop={8}>
              <XIcon size={14} color={colors.tealDeep} strokeWidth={1.8} />
            </Pressable>
          </Animated.View>
        )}

        {/* header (pinned, greeting included — freeze line sits below it, July 13) */}
        <View style={{ flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'space-between' }}>
          <View>
            <Text style={{ fontFamily: fonts.sans, fontSize: 15, color: colors.warmGray }}>{dateLabel}</Text>
            <Text style={{ fontFamily: fonts.sansSemi, fontSize: 28, lineHeight: 34, color: colors.ink, letterSpacing: -0.5, marginTop: 2 }}>
              {greeting()},{'\n'}{userName}
            </Text>
          </View>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, marginTop: 10 }}>
            <Animated.View
              style={[pillStyle, {
                backgroundColor: colors.ink, borderRadius: 22, paddingVertical: 9, paddingHorizontal: 15,
                flexDirection: 'row', alignItems: 'center', gap: 8,
              }]}
            >
              <FlameIcon size={15} />
              <Text style={{ fontFamily: fonts.monoMedium, fontSize: 16, color: colors.cream }}>{streakDays}</Text>
              {streakCeleb && (
                <View pointerEvents="none" style={{ position: 'absolute', top: -12, left: '50%', marginLeft: -8 }}>
                  <CelebStar size={16} durMs={1200} delayMs={500} />
                </View>
              )}
            </Animated.View>
            <Pressable onPress={() => { setNotifOpen(true); setNotifSeen(true); }} style={{
              width: 40, height: 40, borderRadius: 20, backgroundColor: colors.white,
              borderWidth: 1, borderColor: colors.border, alignItems: 'center', justifyContent: 'center',
            }}>
              <BellIcon />
              {!notifSeen && (
                <View style={{
                  position: 'absolute', top: -4, right: -4, minWidth: 18, height: 18, borderRadius: 9,
                  backgroundColor: colors.gold, borderWidth: 2, borderColor: colors.cream,
                  alignItems: 'center', justifyContent: 'center', paddingHorizontal: 5,
                }}>
                  <Text style={{ fontFamily: fonts.sansSemi, fontSize: 11, color: colors.onGold }}>{NOTIFS.length}</Text>
                </View>
              )}
            </Pressable>
          </View>
        </View>
      </View>

      <ScrollView contentContainerStyle={{ paddingHorizontal: 22, paddingBottom: 108 }}>
        {/* stat cards — first scrolling element */}
        <View style={{ flexDirection: 'row', gap: 14, marginTop: 12 }}>
          <StatCard celebrating={statCeleb}>
            <Text style={{ fontFamily: fonts.monoMedium, fontSize: 24, color: colors.ink }}>{ringsShown}/{dailyRings}</Text>
            <Text style={{ fontFamily: fonts.sans, fontSize: 14, color: colors.warmGray, marginTop: 3 }}>Session rings today</Text>
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 3, marginTop: 14 }}>
              {Array.from({ length: dailyRings }, (_, i) => (
                <Svg key={i} width={13} height={13} viewBox="0 0 24 24">
                  <Circle cx={12} cy={12} r={9} fill={ringFill(i)} stroke={ringStroke(i)} strokeWidth={3.6} />
                </Svg>
              ))}
            </View>
          </StatCard>
          <StatCard celebrating={statCeleb}>
            <Text style={{ fontFamily: fonts.monoMedium, fontSize: 24, color: colors.ink }}>
              {weekShown}<Text style={{ fontSize: 16 }}>%</Text>
            </Text>
            <Text style={{ fontFamily: fonts.sans, fontSize: 14, color: colors.warmGray, marginTop: 3 }}>This week</Text>
            <View style={{ flexDirection: 'row', gap: 5, alignItems: 'flex-end', height: 26, marginTop: 10 }}>
              {/* Gold = a day with practice in it; sand = a day with none. The
                  index-based `i < 6` this replaced always painted "6 of 7". */}
              {weekHeights.map((h, i) => (
                <View key={i} style={{
                  flex: 1, height: h, borderRadius: BAR_RADIUS,
                  backgroundColor: (weekPcts[i] ?? 0) > 0 ? colors.gold : colors.sand,
                }} />
              ))}
            </View>
          </StatCard>
        </View>

        {/* affirmations card */}
        <View style={{ backgroundColor: colors.white, borderWidth: 1, borderColor: colors.border, borderRadius: 20, padding: 20, marginTop: 14 }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
            <Pressable onPress={() => nav.navigate('Player')} style={{
              flexDirection: 'row', alignItems: 'center', gap: 7,
              backgroundColor: colors.teal, borderRadius: 17, paddingVertical: 8, paddingHorizontal: 14,
            }}>
              <PlayFill size={11} />
              <Text style={{ fontFamily: fonts.sansMedium, fontSize: 13, color: colors.white }}>Play all</Text>
            </Pressable>
            {/* Label, then record-the-set, then edit — same 28px targets so the
                two icons read as a pair rather than competing affordances. */}
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
              <Text style={{ fontFamily: fonts.sansSemi, fontSize: 11.5, letterSpacing: 1.8, color: colors.warmGray }}>YOUR AFFIRMATIONS</Text>
              <Pressable onPress={() => nav.navigate('VoiceRecorder')} style={{
                width: 28, height: 28, borderRadius: 14, alignItems: 'center', justifyContent: 'center',
                backgroundColor: 'transparent', marginLeft: 2,
              }}>
                <MicIcon size={15} color={colors.inactive} />
              </Pressable>
              <Pressable onPress={startEdit} style={{
                width: 28, height: 28, borderRadius: 14, alignItems: 'center', justifyContent: 'center',
                backgroundColor: editing ? colors.gold : 'transparent',
              }}>
                <PencilIcon size={14} color={editing ? colors.onGold : colors.inactive} />
              </Pressable>
            </View>
          </View>

          {!editing ? (
            <View style={{ marginTop: 8 }}>
              {affs.map((a, i) => {
                const text = affText(store, i);
                const done = track.currentDoneIdx.includes(i);
                const active = audioIdx === i;
                const playing = active && audioPlaying;
                const isExpanded = expanded === i;
                const frac = active ? cardFrac : readCount / affs.length;
                // The divider lives on the wrapper, not the row (Trevor,
                // Sept 11): with it on the row, expanding drew a line BETWEEN
                // an affirmation and its own "Mark as read" control, splitting
                // one card in two. Out here it closes the whole card, control
                // included.
                return (
                  <View key={a.id} style={{
                    borderBottomWidth: 1,
                    borderBottomColor: i < affs.length - 1 ? colors.borderSoft : 'transparent',
                  }}>
                    <Pressable onPress={() => setExpanded(isExpanded ? -1 : i)} style={{
                      flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 11,
                    }}>
                      {/* completion star — design celebStar: rise 18px, overshoot, fade */}
                      {celebIdx === i && (
                        <View pointerEvents="none" style={{ position: 'absolute', right: 38, top: 4, zIndex: 2 }}>
                          <CelebStar size={16} durMs={1000} />
                        </View>
                      )}
                      {/* audio scrub along the row's bottom edge */}
                      {active && (
                        <View style={{ position: 'absolute', left: 0, right: 0, bottom: 0, height: 3, borderRadius: 2, backgroundColor: colors.borderSoft }}>
                          <View style={{ height: 3, borderRadius: 2, backgroundColor: colors.teal, width: `${Math.round(cardFrac * 100)}%` }} />
                        </View>
                      )}
                      {/* The per-card headphone button is gone (Trevor, Sept 12) —
                          with recording living in the edit view it had become a
                          re-record shortcut, so the row gives that width back to
                          the affirmation itself: two lines collapsed, full when
                          expanded. Play all / the mini player handle listening. */}
                      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                        <Text numberOfLines={isExpanded ? undefined : 2} style={{
                          fontFamily: fonts.serifItalic, fontSize: 15, lineHeight: 22,
                          color: done ? colors.teal : colors.ink,
                        }}>
                          “{text}”
                        </Text>
                        {/* Area label takes its chakra accent (Sept 17). The
                            ring beside it stays teal — accents say WHICH area,
                            never how far along you are. */}
                        <Text style={{ fontFamily: fonts.sansSemi, fontSize: 10.5, letterSpacing: 1.4, color: areaAccent(a.area), textTransform: 'uppercase' }}>
                          {a.area}
                        </Text>
                      </View>
                      {/* Status only — the labelled control below does the work. */}
                      {done ? (
                        <DoneMark size={18} />
                      ) : isExpanded || playing ? (
                        <Ring size={26} frac={frac} />
                      ) : (
                        <ChevronDownIcon size={16} />
                      )}
                    </Pressable>

                    {/* A bare ring on the right read as chrome, not a control —
                        worst on the first affirmation, where session progress is
                        empty so nothing even moved. Expanding now reveals a
                        labelled pill: the same session ring, plus the words.
                        Ink/sand outline — teal is AI-only and gold is reserved
                        for the achievement moment this tap triggers.

                        Left-aligned under the text — a right-aligned pass read
                        worse and was reverted (Trevor, Sept 11). */}
                    {isExpanded && !done && (
                      <Animated.View entering={FadeInUp.duration(280)} style={{
                        flexDirection: 'row', alignItems: 'center', gap: 10, paddingTop: 2, paddingBottom: 12,
                      }}>
                        <Pressable
                          onPress={() => markRead(i)}
                          hitSlop={6}
                          style={{
                            flexDirection: 'row', alignItems: 'center', gap: 8,
                            backgroundColor: colors.white, borderWidth: 1, borderColor: colors.sand,
                            borderRadius: 19, paddingVertical: 8, paddingHorizontal: 14,
                          }}
                        >
                          <Ring size={17} frac={frac} />
                          <Text style={{ fontFamily: fonts.sansMedium, fontSize: 13.5, color: colors.ink }}>
                            Mark as read
                          </Text>
                        </Pressable>
                        <Text style={{ flexShrink: 1, fontFamily: fonts.sans, fontSize: 12.5, color: colors.inactive }}>
                          {readCount} of {affs.length}
                        </Text>
                      </Animated.View>
                    )}
                  </View>
                );
              })}
            </View>
          ) : (
            <View style={{ gap: 14, marginTop: 16 }}>
              {affs.map((a, i) => (
                <View key={a.id} style={{ gap: 6 }}>
                  <Text style={{ fontFamily: fonts.sansSemi, fontSize: 10.5, letterSpacing: 1.4, color: areaAccent(a.area), textTransform: 'uppercase' }}>
                    {a.area}
                  </Text>
                  <TextInput
                    value={drafts[i] ?? ''}
                    onChangeText={t => setDrafts(d => { const nd = [...d]; nd[i] = t; return nd; })}
                    multiline
                    style={{
                      borderRadius: 12, borderWidth: 1, borderColor: colors.sand, backgroundColor: colors.white,
                      paddingVertical: 10, paddingHorizontal: 12, minHeight: 68,
                      fontFamily: fonts.serifItalic, fontSize: 15, lineHeight: 22, color: colors.ink, textAlignVertical: 'top',
                    }}
                  />
                  {/* Record lives with editing now — the two things you'd do to
                      one affirmation sit together instead of in the dropdown. */}
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, marginTop: 2 }}>
                    <Pressable
                      onPress={() => nav.navigate('VoiceRecorder', { affirmationId: a.id })}
                      style={{
                        flexDirection: 'row', alignItems: 'center', gap: 7,
                        backgroundColor: colors.white, borderWidth: 1, borderColor: colors.sand,
                        borderRadius: 18, paddingVertical: 7, paddingHorizontal: 13,
                      }}
                    >
                      <MicIcon size={13} color={colors.ink} />
                      <Text style={{ fontFamily: fonts.sansMedium, fontSize: 13, color: colors.ink }}>
                        {voiceRecordings[a.id] ? 'Re-record' : 'Record in my voice'}
                      </Text>
                    </Pressable>
                    <Text style={{ fontFamily: fonts.sans, fontSize: 12.5, color: colors.inactive }}>
                      {voiceRecordings[a.id] ? 'Your voice' : 'AI voice'}
                    </Text>
                  </View>
                </View>
              ))}
              <View style={{ flexDirection: 'row', gap: 10, marginTop: 4 }}>
                <Pressable onPress={() => setEditing(false)} style={{
                  flex: 1, height: 46, borderRadius: 23, borderWidth: 1, borderColor: colors.sand,
                  alignItems: 'center', justifyContent: 'center',
                }}>
                  <Text style={{ fontFamily: fonts.sans, fontSize: 15, color: colors.ink }}>Cancel</Text>
                </Pressable>
                <Pressable onPress={saveEdit} style={{
                  flex: 1, height: 46, borderRadius: 23, backgroundColor: colors.teal,
                  alignItems: 'center', justifyContent: 'center',
                }}>
                  <Text style={{ fontFamily: fonts.sansMedium, fontSize: 15, color: colors.cream }}>Save changes</Text>
                </Pressable>
              </View>
            </View>
          )}
        </View>

        {/* The full mind movie tile lived here. Removed for v1 (Sept 11) with
            the rest of the media layer — see the deferred list in Confluence
            §4. Restore from git when the media release is scheduled. */}
      </ScrollView>

      {/* once-a-day streak confetti */}
      {streakCeleb && (
        <View pointerEvents="none" style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, overflow: 'hidden', zIndex: 40 }}>
          <Confetti />
        </View>
      )}

      {/* notifications sheet */}
      {notifOpen && (
        <>
          <Animated.View entering={FadeIn.duration(250)} style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, backgroundColor: colors.scrim, zIndex: 40 }}>
            <Pressable onPress={() => setNotifOpen(false)} style={{ flex: 1 }} />
          </Animated.View>
          {/* The sheet used to sit at bottom:8, which the liquid-glass tab bar
              now floats directly on top of — it's absolutely positioned and
              painted by the navigator, above anything a screen renders. So the
              sheet stops above the bar instead of being partly covered by it:
              bar height (62) + its own bottom offset + a breathing gap. */}
          <Animated.View entering={FadeInUp.duration(300)} style={{
            position: 'absolute', left: 8, right: 8, zIndex: 41,
            bottom: (insets.bottom > 0 ? insets.bottom : 12) + TAB_BAR_TOTAL_H + 12,
            backgroundColor: colors.cream, borderRadius: 30, paddingTop: 22, paddingHorizontal: 20, paddingBottom: 12,
            maxHeight: '70%',
          }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 4, paddingBottom: 10 }}>
              <Text style={{ fontFamily: fonts.sansSemi, fontSize: 18, color: colors.ink }}>Notifications</Text>
              <Pressable onPress={() => setNotifOpen(false)} hitSlop={8}>
                <XIcon size={16} />
              </Pressable>
            </View>
            <ScrollView>
              {NOTIFS.map((n, i) => {
                if (notifDeclined[i]) return null;
                const av = notifAv()[i % 5];
                const accepted = !!notifAccepted[i];
                return (
                  <View key={i} style={{
                    flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 11, paddingHorizontal: 4,
                    borderBottomWidth: 1, borderBottomColor: colors.borderSoft,
                  }}>
                    <View>
                      <SocialAvatar name={n.name} size={46} bg={av.bg} ink={av.ink} fontSize={17} />
                      <View style={{
                        position: 'absolute', right: -4, bottom: -4, width: 20, height: 20, borderRadius: 10,
                        backgroundColor: n.type === 'like' ? colors.gold : colors.ink,
                        borderWidth: 2, borderColor: colors.cream, alignItems: 'center', justifyContent: 'center',
                      }}>
                        <NotifBadge type={n.type} />
                      </View>
                    </View>
                    <Text style={{ flex: 1, fontFamily: fonts.sans, fontSize: 14, color: colors.umber, lineHeight: 20 }}>
                      <Text style={{ fontFamily: fonts.sansSemi, color: colors.ink }}>{n.name}</Text> {n.text}{' '}
                      <Text style={{ color: colors.inactive }}>· {n.time}</Text>
                    </Text>
                    {/* Accept forms the connection; the X declines it. Both are
                        offered because a two-way model needs a real "no" — the
                        old single "Add back" left no way to refuse. */}
                    {n.type === 'request' && !accepted && (
                      <>
                        <Pressable onPress={() => setNotifAccepted(a => ({ ...a, [i]: true }))} style={{
                          height: 32, borderRadius: 16, paddingHorizontal: 14, backgroundColor: colors.teal,
                          alignItems: 'center', justifyContent: 'center',
                        }}>
                          <Text style={{ fontFamily: fonts.sansMedium, fontSize: 13, color: colors.white }}>Accept</Text>
                        </Pressable>
                        <Pressable onPress={() => setNotifDeclined(d => ({ ...d, [i]: true }))} hitSlop={8} style={{ paddingLeft: 2, paddingVertical: 6 }}>
                          <XIcon size={14} />
                        </Pressable>
                      </>
                    )}
                    {n.type === 'request' && accepted && (
                      <View style={{ height: 32, borderRadius: 16, paddingHorizontal: 12, backgroundColor: colors.chip, alignItems: 'center', justifyContent: 'center' }}>
                        <Text style={{ fontFamily: fonts.sans, fontSize: 13, color: colors.warmGray }}>Connected</Text>
                      </View>
                    )}
                  </View>
                );
              })}
            </ScrollView>
          </Animated.View>
        </>
      )}
    </Animated.View>
  );
}
