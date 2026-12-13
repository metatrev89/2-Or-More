/**
 * Affirmation persistence (Supabase).
 *
 * Until Sept 12, 2026 nothing was ever written to the database — affirmations
 * lived only in the stateless session blob round-tripping through the phone and
 * in the app's in-memory store, so they vanished on relaunch and Home fell back
 * to mock data. (Trevor lost a full real set this way, keeping 7 voice
 * recordings keyed to affirmation ids that existed nowhere.) This module is the
 * fix: generate → save → reload.
 *
 * Writes go through the USER'S OWN JWT, not a service-role key. The RLS
 * policies ("own goals" / "own affirmations", FOR ALL USING auth.uid() =
 * user_id) enforce ownership at the database, which keeps the Worker stateless
 * and keeps a powerful secret off the edge.
 */
import { isLiveMode, supabase } from './supabase';
import type { AffirmationDTO } from './client';

/** Backend life_area enum → display label. Mirrors AREA_LABELS in client.ts. */
const AREA_TO_LABEL: Record<string, string> = {
  health_body: 'Health & Body',
  emotions_creativity: 'Emotions & Creativity',
  career_purpose: 'Career, Purpose & Power',
  relationships_love: 'Relationships & Love',
  communication_expression: 'Communication & Expression',
  mindset_growth: 'Mindset, Vision & Growth',
  spirit_purpose: 'Spirit & Purpose',
  open_capture: 'Anything Else',
};
const LABEL_TO_AREA: Record<string, string> = Object.fromEntries(
  Object.entries(AREA_TO_LABEL).map(([slug, label]) => [label, slug]),
);

/**
 * Who is signed in — with "couldn't tell" kept apart from "nobody" (Dec 13).
 *
 * When the stored access token has expired, getSession() refreshes it over the
 * network, and if that refresh FAILS it returns `{ session: null, error }`.
 * That null means "unknown right now", not "signed out". Treating it as signed
 * out made loadAffirmations answer `[]` ("account is empty") instead of null
 * ("failed, retry"), so Home stopped looking: Supabase's edge returned 526 on
 * the refresh for ~2 minutes and the real set never loaded, even after the
 * refresh succeeded.
 */
type SessionUser = { id: string } | 'signedOut' | 'unknown';

async function sessionUser(): Promise<SessionUser> {
  if (!isLiveMode) return 'signedOut';
  try {
    const { data, error } = await supabase().auth.getSession();
    if (data.session) return { id: data.session.user.id };
    return error ? 'unknown' : 'signedOut';
  } catch {
    return 'unknown';
  }
}

async function currentUserId(): Promise<string | null> {
  const u = await sessionUser();
  return typeof u === 'object' ? u.id : null;
}

/**
 * Save a freshly generated set. Goals go first (affirmations reference them),
 * then the affirmations themselves, preserving the ids the backend minted so
 * voice recordings — which are keyed by affirmation id — keep matching.
 *
 * Upserts, so re-running this is safe and editing a statement later just
 * updates the row.
 */
export async function saveAffirmationSet(affs: AffirmationDTO[]): Promise<boolean> {
  const userId = await currentUserId();
  if (!userId || affs.length === 0) return false;
  try {
    const sb = supabase();

    // Goals carry the area + "You said" text the review screen renders.
    const goals = affs
      .filter(a => a.goalId)
      .map((a, i) => ({
        id: a.goalId!,
        user_id: userId,
        area: LABEL_TO_AREA[a.area] ?? 'open_capture',
        raw_text: a.youSaid || a.statement,
        sort_order: i,
      }));
    if (goals.length) {
      const { error } = await sb.from('goals').upsert(goals, { onConflict: 'id' });
      if (error) return false;
    }

    const rows = affs.map(a => ({
      id: a.id,
      user_id: userId,
      goal_id: a.goalId ?? null,
      statement: a.statement,
      is_identity: !!a.isIdentity,
    }));
    const { error } = await sb.from('affirmations').upsert(rows, { onConflict: 'id' });
    return !error;
  } catch {
    return false;
  }
}

/** Persist a single edited statement. Best-effort; local state already updated. */
export async function updateAffirmationText(id: string, statement: string): Promise<void> {
  const userId = await currentUserId();
  if (!userId) return;
  try {
    await supabase().from('affirmations')
      .update({ statement, updated_at: new Date().toISOString() })
      .eq('id', id);
  } catch { /* best-effort */ }
}

/**
 * Load the signed-in user's set, newest-first by creation, joined to goals for
 * the area chip and "You said" line.
 *
 * Returns [] when signed out or genuinely empty, and **null when the load
 * FAILED** (Oct 18). Those used to be the same `[]`, and Home read both as
 * "this account has nothing" — so one rejected request swapped the user's
 * real set for the design mock, which has no recordings, and the Player had
 * nothing to play. Callers must not fall back to mock data on null.
 *
 * A 401 gets one retry after an explicit token refresh. Trevor's logs showed
 * the exact race: on relaunch `/auth/v1/token` refreshed (200) and the
 * affirmations GET half a second later still went out with the expired JWT
 * (401).
 */
export async function loadAffirmations(): Promise<AffirmationDTO[] | null> {
  const who = await sessionUser();
  if (who === 'unknown') return null; // token refresh failed — retry, never "empty"
  if (who === 'signedOut') return [];
  const query = () => supabase()
    .from('affirmations')
    .select('id, goal_id, statement, is_identity, created_at, goals(area, raw_text, sort_order)')
    .order('created_at', { ascending: true });
  try {
    let res = await query();
    if (res.error && isAuthRejection(res.status, res.error)) {
      await supabase().auth.refreshSession();
      res = await query();
    }
    const { data, error } = res;
    if (error || !data) return null;

    return (data as unknown as DbAffirmationRow[]).map(row => {
      const goal = Array.isArray(row.goals) ? row.goals[0] : row.goals;
      return {
        id: row.id,
        goalId: row.goal_id ?? undefined,
        statement: row.statement,
        isIdentity: !!row.is_identity,
        area: AREA_TO_LABEL[goal?.area ?? ''] ?? 'Anything Else',
        youSaid: goal?.raw_text ?? '',
        // `alt` isn't stored — the reword button fetches a fresh phrasing live.
        alt: row.statement,
      } satisfies AffirmationDTO;
    });
  } catch {
    return null;
  }
}

/** An expired or rejected JWT — worth one refresh-and-retry. */
function isAuthRejection(status: number, error: { code?: string; message?: string }): boolean {
  return status === 401 || error.code === 'PGRST301' || /jwt/i.test(error.message ?? '');
}

interface DbAffirmationRow {
  id: string;
  goal_id: string | null;
  statement: string;
  is_identity: boolean;
  created_at: string;
  goals: { area: string; raw_text: string; sort_order: number } | { area: string; raw_text: string; sort_order: number }[] | null;
}
