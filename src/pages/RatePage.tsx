import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import {
  AudioWaveform,
  Check,
  CircleHelp,
  Coffee,
  FileX,
  Headphones,
  Hand,
  LoaderCircle,
  MessageSquare,
  PartyPopper,
  Repeat,
  RotateCcw,
  TriangleAlert,
  Undo2,
  VolumeX,
} from "lucide-react";
import {
  apiRateSession,
  apiRateSubmit,
  apiRateUndo,
  type RateItem,
  type RateState,
} from "../utils/api";
import "./rate.css";

const LETTER_LABEL = { dad: "Ḍād ض", ayn: "ʿAyn ع" } as const;
const HARAKAH_LABEL = { fatha: "fatḥah", kasra: "kasrah", damma: "ḍammah", sukoon: "sukūn" } as const;
const PROBLEM_ICON: Record<string, typeof FileX> = {
  unplayable: FileX,
  silent: VolumeX,
  noisy: AudioWaveform,
  wrong_item: Repeat,
  other: MessageSquare,
};
const REPLAY_GAP_MS = 700;
const MAX_AUTO_PLAYS = 12;
// Covers waiting for a download too, so allow for a slow connection before offering Retry.
const LOAD_TIMEOUT_MS = 20_000;
const BREAK_EVERY = 100;
const SAVED_CHIP_MS = 1200;
const RETRY_MAX_MS = 15_000;
// Lowest score that counts as acceptable; marked on the bar at its centre line.
const MIN_ACCEPTABLE = 6;
// Clips kept downloaded beyond the current one (each is ~10–20 KB).
const PREFETCH_AHEAD = 5;
const PREFETCH_PARALLEL = 2;
const FETCH_TIMEOUT_MS = 30_000;

/**
 * Downloads clips into memory ahead of time so the next ones play instantly on a slow connection.
 * Keyed by queue position, not URL: the server re-signs audio links on every save, so a URL-keyed
 * (browser) cache would miss. If a download fails, the clip falls back to streaming its signed URL.
 */
class ClipCache {
  private entries = new Map<number, { promise: Promise<string>; blobUrl?: string; ctrl: AbortController }>();
  private waiting: (() => void)[] = [];
  private running = 0;

  /** Resolves to a playable src: a local blob URL, or the signed URL if the download failed. */
  get(item: RateItem): Promise<string> {
    const existing = this.entries.get(item.position);
    if (existing) return existing.promise;
    const ctrl = new AbortController();
    const entry = { ctrl, promise: Promise.resolve(""), blobUrl: undefined as string | undefined };
    entry.promise = this.slot(async () => {
      const timer = window.setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
      try {
        const res = await fetch(item.audioUrl, { signal: ctrl.signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const blob = await res.blob();
        if (blob.size < 200) throw new Error("empty clip");
        entry.blobUrl = URL.createObjectURL(blob);
        return entry.blobUrl;
      } finally {
        window.clearTimeout(timer);
      }
    }, ctrl.signal).catch(() => {
      // Forget the failure so a later prefetch or a Retry can try again.
      if (this.entries.get(item.position) === entry) this.entries.delete(item.position);
      return item.audioUrl;
    });
    this.entries.set(item.position, entry);
    return entry.promise;
  }

  /** The local copy if it has finished downloading. */
  ready(position: number): string | undefined {
    return this.entries.get(position)?.blobUrl;
  }

  /** Discard one clip so the next request downloads it again. */
  forget(position: number) {
    const e = this.entries.get(position);
    if (!e) return;
    e.ctrl.abort();
    if (e.blobUrl) URL.revokeObjectURL(e.blobUrl);
    this.entries.delete(position);
  }

  /** Drop (and stop downloading) everything outside `keep`. */
  keepOnly(keep: Set<number>) {
    for (const position of [...this.entries.keys()]) {
      if (!keep.has(position)) this.forget(position);
    }
  }

  // At most PREFETCH_PARALLEL downloads at once, first come first served, so the clip needed
  // soonest (always requested first) isn't sharing a slow connection with five others.
  private async slot<T>(job: () => Promise<T>, signal: AbortSignal): Promise<T> {
    if (this.running >= PREFETCH_PARALLEL) await new Promise<void>((r) => this.waiting.push(r));
    this.running += 1;
    try {
      if (signal.aborted) throw new Error("aborted");
      return await job();
    } finally {
      this.running -= 1;
      this.waiting.shift()?.();
    }
  }
}

type Phase = "loading" | "invalid" | "intro" | "rating" | "break" | "done";
type Answer = { position: number; score?: number; problem?: string; note?: string; plays: number; ms: number };

export function RatePage({ token }: { token: string }) {
  const [phase, setPhase] = useState<Phase>("loading");
  const [name, setName] = useState("");
  const [problems, setProblems] = useState<Record<string, string>>({});
  const [state, setState] = useState<RateState | null>(null);
  // Answers not yet confirmed by the server, oldest first; pending[0] is the one being sent.
  // The page moves on as soon as an answer is given, so the server round trip never blocks rating.
  const [pending, setPending] = useState<Answer[]>([]);
  const [retrying, setRetrying] = useState(false);
  const [undoing, setUndoing] = useState(false);
  const [saved, setSaved] = useState<{ label: string; at: number } | null>(null);
  const [sheet, setSheet] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const sessionCount = useRef(0);
  const lastAnswered = useRef<number | null>(null);
  const pendingRef = useRef(pending);
  pendingRef.current = pending;
  const drainWaiters = useRef<(() => void)[]>([]);

  useEffect(() => {
    apiRateSession(token)
      .then((s) => {
        setName(s.rater.name);
        setProblems(s.problems);
        setState(s);
        setPhase(s.upcoming.length ? "intro" : "done");
      })
      .catch(() => setPhase("invalid"));
  }, [token]);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 3200);
    return () => clearTimeout(t);
  }, [toast]);

  useEffect(() => {
    if (!saved) return;
    const t = setTimeout(() => setSaved(null), SAVED_CHIP_MS);
    return () => clearTimeout(t);
  }, [saved]);

  const pendingPositions = new Set(pending.map((a) => a.position));
  const queue = state ? state.upcoming.filter((i) => !pendingPositions.has(i.position)) : [];
  const current = queue[0] ?? null;
  const done = (state?.done ?? 0) + pending.length;
  const canUndo = pending.length > 0 || !!state?.canUndo;

  // Send answers one at a time, in order. Saves are upserts, so a retry can't create a duplicate.
  const head = pending[0];
  useEffect(() => {
    if (!head) return;
    let cancelled = false;
    let attempt = 0;
    let timer: number | undefined;
    const send = () => {
      apiRateSubmit({ t: token, ...head })
        .then((next) => {
          if (cancelled) return;
          setRetrying(false);
          setState(next);
          setPending((p) => p.slice(1));
        })
        .catch((e: { status?: number }) => {
          if (cancelled) return;
          if (e.status && e.status >= 400 && e.status < 500) {
            // Rejected, not lost in transit: drop it so the clip comes back to be answered again.
            setRetrying(false);
            setPending((p) => p.slice(1));
            if (lastAnswered.current === head.position) lastAnswered.current = null;
            setToast("One answer wasn't saved. That clip will come up again.");
            return;
          }
          setRetrying(true);
          timer = window.setTimeout(send, Math.min(1000 * 2 ** attempt++, RETRY_MAX_MS));
        });
    };
    send();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [head, token]);

  useEffect(() => {
    if (!pending.length) drainWaiters.current.splice(0).forEach((resolve) => resolve());
  }, [pending.length]);

  const hasPending = pending.length > 0;
  useEffect(() => {
    if (!hasPending) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [hasPending]);

  // Finished once the server confirms every answer and has nothing left to send.
  useEffect(() => {
    if (phase === "rating" && state && !state.upcoming.length && !hasPending) setPhase("done");
  }, [phase, state, hasPending]);

  // Keep the current clip and the next few downloaded, starting while the intro is still showing.
  const cacheRef = useRef<ClipCache | null>(null);
  cacheRef.current ??= new ClipCache();
  const cache = cacheRef.current;
  const ahead = queue.slice(0, 1 + PREFETCH_AHEAD);
  const aheadKey = ahead.map((i) => i.position).join(",");
  useEffect(() => {
    // Answers still being sent stay cached so an Undo replays instantly.
    cache.keepOnly(new Set([...ahead.map((i) => i.position), ...pendingRef.current.map((a) => a.position)]));
    for (const item of ahead) void cache.get(item);
  }, [aheadKey]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => cache.keepOnly(new Set()), [cache]);

  const player = usePlayer(phase === "rating" && !undoing ? current : null, cache);
  // Start/Continue taps call this so iOS treats the first play as user-initiated.
  const beginRating = () => {
    if (current) player.prime(current);
    setPhase("rating");
  };

  const submit = useCallback(
    (answer: { score?: number; problem?: string; note?: string }) => {
      // The ref guards against a double tap answering the same clip twice before the page re-renders.
      if (!current || undoing || lastAnswered.current === current.position) return;
      lastAnswered.current = current.position;
      setSheet(false);
      player.stop();
      setPending((p) => [
        ...p,
        { position: current.position, ...answer, plays: player.plays, ms: player.elapsedMs() },
      ]);
      setSaved({ label: answer.score ? `Saved ${answer.score}` : "Flagged", at: Date.now() });
      sessionCount.current += 1;
      if (sessionCount.current % BREAK_EVERY === 0) setPhase("break");
    },
    [current, player, undoing]
  );

  const undo = useCallback(async () => {
    if (undoing || !canUndo) return;
    const wentBack = () => {
      sessionCount.current = Math.max(0, sessionCount.current - 1);
      lastAnswered.current = null;
      setSaved(null);
      setPhase("rating");
      setToast("Went back one clip");
    };
    // An answer still queued behind the one being sent can be taken back without the server.
    if (pendingRef.current.length > 1) {
      setPending((p) => p.slice(0, -1));
      wentBack();
      return;
    }
    setUndoing(true);
    try {
      if (pendingRef.current.length) await new Promise<void>((r) => drainWaiters.current.push(r));
      setState(await apiRateUndo(token));
      wentBack();
    } catch {
      setToast("Couldn't undo. Try again.");
    } finally {
      setUndoing(false);
    }
  }, [canUndo, token, undoing]);

  // Keyboard: 1–9 and 0 (=10) rate, space replays, U undoes, P opens audio problems.
  useEffect(() => {
    if (phase !== "rating") return;
    const onKey = (e: KeyboardEvent) => {
      if (sheet || e.metaKey || e.ctrlKey || e.altKey) return;
      if (/^[0-9]$/.test(e.key) && player.heard) {
        e.preventDefault();
        submit({ score: e.key === "0" ? 10 : Number(e.key) });
      } else if (e.key === " ") {
        e.preventDefault();
        player.replay();
      } else if (e.key.toLowerCase() === "u" || e.key === "Backspace") {
        e.preventDefault();
        void undo();
      } else if (e.key.toLowerCase() === "p") {
        e.preventDefault();
        setSheet(true);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [phase, player, sheet, submit, undo]);

  const pct = state && state.total ? (done / state.total) * 100 : 0;

  return (
    <div className="rate">
      <div className="rate-progress" aria-hidden>
        <div style={{ width: `${pct}%` }} />
      </div>

      {phase === "loading" && (
        <Screen icon={<LoaderCircle className="animate-spin" />} title="Loading…" />
      )}

      {phase === "invalid" && (
        <Screen
          icon={<TriangleAlert />}
          title="This link doesn't work"
          text="Check that you opened the full link you were sent, or ask the researcher for a new one."
        />
      )}

      {phase === "intro" && state && (
        <Intro
          name={name}
          resuming={state.done > 0}
          done={state.done}
          total={state.total}
          onStart={beginRating}
        />
      )}

      {phase === "break" && state && (
        <Screen
          icon={<Coffee />}
          title="Time for a short break"
          text={`You've rated ${sessionCount.current} clips in a row. Rest your ears for a few minutes; your place is saved, so you can also close this page and come back later.`}
        >
          <button className="rate-btn is-primary" onClick={beginRating}>
            Continue rating
          </button>
        </Screen>
      )}

      {phase === "done" && (
        <Screen
          icon={<PartyPopper />}
          title="All done. Thank you!"
          text={`You rated every clip${state ? ` (${state.total.toLocaleString()} in total)` : ""}. You can close this page.`}
        >
          {canUndo && (
            <button className="rate-btn" onClick={() => void undo()} disabled={undoing}>
              <Undo2 /> Change my last answer
            </button>
          )}
        </Screen>
      )}

      {phase === "rating" && state && !current && (
        <Screen icon={<LoaderCircle className="animate-spin" />} title="Saving your answers…" />
      )}

      {phase === "rating" && state && current && (
        <>
          <div className="rate-top">
            <span>
              <strong>{(done + 1).toLocaleString()}</strong> of {state.total.toLocaleString()}
            </span>
            {saved ? (
              <span key={saved.at} className="rate-saved">
                <Check /> {saved.label}
              </span>
            ) : (
              <span>{Math.round(pct)}% done</span>
            )}
          </div>

          <main className="rate-main">
            <PromptCard
              key={current.position}
              item={current}
              player={player}
              onMarkUnplayable={() => submit({ problem: "unplayable" })}
            />

            <ScoreBar
              locked={!player.heard || undoing}
              lockedHint={player.failed ? "This clip can't be scored. Skip it with the buttons above." : undefined}
              onCommit={(score) => submit({ score })}
            />

            <div className="rate-actions">
              <button className="rate-btn" onClick={() => void undo()} disabled={!canUndo || undoing}>
                <Undo2 /> Undo
              </button>
              <button className="rate-btn is-warn" onClick={() => setSheet(true)} disabled={undoing}>
                <TriangleAlert /> Audio problem
              </button>
            </div>

            <div className="rate-kbd">
              <kbd>1</kbd>–<kbd>9</kbd>, <kbd>0</kbd> = 10 · <kbd>Space</kbd> replay · <kbd>U</kbd> undo ·{" "}
              <kbd>P</kbd> audio problem
            </div>
          </main>
        </>
      )}

      {sheet && (
        <ProblemSheet
          problems={problems}
          suggested={player.failed ? "unplayable" : null}
          onPick={(problem, note) => submit({ problem, note })}
          onClose={() => setSheet(false)}
        />
      )}

      {retrying ? (
        <div className="rate-toast" role="status">
          Not saved yet. Reconnecting…
        </div>
      ) : (
        toast && <div className="rate-toast" role="status">{toast}</div>
      )}
    </div>
  );
}

/* ─── Audio ─────────────────────────────────────────────────────────────── */

type Player = ReturnType<typeof usePlayer>;

/**
 * Plays the current clip on a loop with a short gap. `heard` turns true after one full play.
 * Audio comes from the clip cache, so a clip downloaded ahead starts instantly, and the server
 * re-signing its URL mid-clip no longer restarts it (the effect is keyed by position only).
 */
function usePlayer(item: RateItem | null, cache: ClipCache) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const gapTimer = useRef<number | undefined>(undefined);
  const loadTimer = useRef<number | undefined>(undefined);
  const startedAt = useRef<number | null>(null);
  const playsRef = useRef(0);
  const [plays, setPlays] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [progress, setProgress] = useState(0);
  // Keyed by position, so a stale "heard" from the previous clip can't unlock the next one.
  const [heardFor, setHeardFor] = useState<number | null>(null);
  const [failed, setFailed] = useState(false);
  // Bumped by Retry to reload the same clip from scratch.
  const [attempt, setAttempt] = useState(0);
  const itemRef = useRef(item);
  itemRef.current = item;

  if (!audioRef.current && typeof Audio !== "undefined") audioRef.current = new Audio();

  const clearTimers = () => {
    window.clearTimeout(gapTimer.current);
    window.clearTimeout(loadTimer.current);
  };

  const start = useCallback(() => {
    const a = audioRef.current;
    if (!a || !a.src) return;
    a.currentTime = 0;
    a.play().catch((e: DOMException) => {
      if (e.name !== "AbortError" && e.name !== "NotAllowedError") setFailed(true);
    });
  }, []);

  useEffect(() => {
    const a = audioRef.current;
    if (!a) return;
    clearTimers();
    a.pause();
    playsRef.current = 0;
    setPlays(0);
    setPlaying(false);
    setProgress(0);
    setHeardFor(null);
    setFailed(false);
    startedAt.current = null;
    const clip = itemRef.current;
    if (!clip) return;
    let cancelled = false;

    const fail = () => {
      clearTimers();
      setPlaying(false);
      setFailed(true);
    };
    const onPlaying = () => {
      window.clearTimeout(loadTimer.current);
      startedAt.current ??= performance.now();
      setPlaying(true);
    };
    const onTime = () => setProgress(a.duration ? a.currentTime / a.duration : 0);
    const onMeta = () => {
      if (!Number.isFinite(a.duration) || a.duration < 0.15) fail();
    };
    const onEnded = () => {
      setPlaying(false);
      setProgress(1);
      playsRef.current += 1;
      setPlays(playsRef.current);
      setHeardFor(clip.position);
      if (playsRef.current < MAX_AUTO_PLAYS) gapTimer.current = window.setTimeout(start, REPLAY_GAP_MS);
    };

    a.addEventListener("playing", onPlaying);
    a.addEventListener("timeupdate", onTime);
    a.addEventListener("loadedmetadata", onMeta);
    a.addEventListener("ended", onEnded);
    a.addEventListener("error", fail);
    loadTimer.current = window.setTimeout(fail, LOAD_TIMEOUT_MS);
    const play = (src: string) => {
      if (cancelled) return;
      if (a.src !== src) {
        a.src = src;
        a.load();
      }
      start();
    };
    // Already downloaded: play synchronously (keeps iOS happy). Otherwise wait for the download.
    const ready = cache.ready(clip.position);
    if (ready) play(ready);
    else void cache.get(clip).then(play);

    return () => {
      cancelled = true;
      clearTimers();
      a.pause();
      a.removeEventListener("playing", onPlaying);
      a.removeEventListener("timeupdate", onTime);
      a.removeEventListener("loadedmetadata", onMeta);
      a.removeEventListener("ended", onEnded);
      a.removeEventListener("error", fail);
    };
  }, [item?.position, attempt, cache, start]); // eslint-disable-line react-hooks/exhaustive-deps

  return {
    plays,
    playing,
    progress,
    heard: item !== null && heardFor === item.position,
    failed,
    replay: () => {
      clearTimers();
      setFailed(false);
      start();
    },
    retry: () => {
      if (!item) return;
      cache.forget(item.position);
      setAttempt((n) => n + 1);
    },
    /** Called from a tap so iOS lets this element play later without another tap. */
    prime: (next: RateItem) => {
      const a = audioRef.current;
      if (!a) return;
      a.src = cache.ready(next.position) ?? next.audioUrl;
      a.play().catch(() => {});
    },
    stop: () => {
      clearTimers();
      audioRef.current?.pause();
    },
    elapsedMs: () => (startedAt.current ? Math.round(performance.now() - startedAt.current) : 0),
  };
}

/* ─── Prompt ────────────────────────────────────────────────────────────── */

function PromptCard({
  item,
  player,
  onMarkUnplayable,
}: {
  item: RateItem;
  player: Player;
  onMarkUnplayable: () => void;
}) {
  const r = 14;
  const circ = 2 * Math.PI * r;
  return (
    <div className="rate-card">
      <div className="rate-tags">
        <span className="rate-tag">{LETTER_LABEL[item.letter]}</span>
        <span className="rate-tag">{HARAKAH_LABEL[item.harakah]}</span>
        <span className="rate-tag">{item.kind === "letter" ? "Letter" : "Word"}</span>
      </div>

      <div className={`rate-glyph ${item.kind === "letter" ? "is-letter" : "is-word"}`}>{item.textAr}</div>

      {player.failed ? (
        <div className="rate-error">
          <div className="title">
            <TriangleAlert size={18} /> This clip won't play
          </div>
          <p>It may be corrupt or empty. Try once more, or mark it and move on.</p>
          <div style={{ display: "flex", gap: 10, flexWrap: "wrap", justifyContent: "center" }}>
            <button className="rate-btn" onClick={player.retry}>
              <RotateCcw /> Try again
            </button>
            <button className="rate-btn is-warn" onClick={onMarkUnplayable}>
              <FileX /> Mark as unplayable
            </button>
          </div>
        </div>
      ) : (
        <button
          className="rate-listen"
          onClick={player.replay}
          style={{ background: "none", border: 0, padding: 4 }}
          aria-label="Replay clip"
        >
          <svg className="rate-ring" viewBox="0 0 34 34" aria-hidden>
            <circle className="track" cx="17" cy="17" r={r} />
            <circle
              className="fill"
              cx="17"
              cy="17"
              r={r}
              strokeDasharray={circ}
              strokeDashoffset={circ * (1 - player.progress)}
              transform="rotate(-90 17 17)"
            />
          </svg>
          <span className={`rate-bars ${player.playing ? "is-on" : ""}`} aria-hidden>
            <span />
            <span />
            <span />
            <span />
          </span>
          <span>{player.playing ? "Playing" : player.heard ? "Tap to replay" : "Loading audio…"}</span>
          <span className="rate-dots" aria-label={`Played ${player.plays} times`}>
            {Array.from({ length: Math.min(player.plays, 6) }, (_, i) => (
              <i key={i} className="on" />
            ))}
          </span>
        </button>
      )}
    </div>
  );
}

/* ─── Score bar ─────────────────────────────────────────────────────────── */

/** Drag (or tap) along the bar; releasing commits the score. Starts empty, no default. */
function ScoreBar({
  locked,
  lockedHint,
  onCommit,
}: {
  locked: boolean;
  lockedHint?: string;
  onCommit: (score: number) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [value, setValue] = useState<number | null>(null);
  const [dragging, setDragging] = useState(false);

  const valueAt = (clientX: number) => {
    const rect = ref.current!.getBoundingClientRect();
    const x = Math.min(Math.max(clientX - rect.left, 0), rect.width - 1);
    return Math.floor((x / rect.width) * 10) + 1;
  };

  return (
    <div className="rate-score">
      <div className="rate-score-head">
        <span>1 · Clearly incorrect</span>
        <span>Fully correct · 10</span>
      </div>
      <div
        ref={ref}
        className={`rate-bar ${locked ? "is-locked" : ""}`}
        role="slider"
        aria-label={`Score from 1 to 10; ${MIN_ACCEPTABLE} is the minimum acceptable`}
        aria-valuemin={1}
        aria-valuemax={10}
        aria-valuenow={value ?? undefined}
        aria-disabled={locked}
        onPointerDown={(e) => {
          if (locked) return;
          try {
            e.currentTarget.setPointerCapture(e.pointerId);
          } catch {
            // Capture can fail for synthetic pointers; dragging still works within the bar.
          }
          setDragging(true);
          setValue(valueAt(e.clientX));
        }}
        onPointerMove={(e) => dragging && setValue(valueAt(e.clientX))}
        onPointerUp={(e) => {
          if (!dragging) return;
          setDragging(false);
          const v = valueAt(e.clientX);
          setValue(null);
          onCommit(v);
        }}
        onPointerCancel={() => {
          setDragging(false);
          setValue(null);
        }}
      >
        {value !== null && <div className="rate-bar-fill" style={{ width: `${value * 10}%` }} />}
        {Array.from({ length: 10 }, (_, i) => (
          <div key={i} className={`rate-bar-cell ${value !== null && i < value ? "is-in" : ""}`}>
            {i + 1}
          </div>
        ))}
        <div className="rate-bar-min" style={{ left: `${(MIN_ACCEPTABLE - 1) * 10}%` }} aria-hidden />
        {value !== null && (
          <div className="rate-bubble" style={{ left: `${value * 10 - 5}%` }}>
            {value}
          </div>
        )}
      </div>
      <div className="rate-min-note" aria-hidden>
        <span style={{ left: `${(MIN_ACCEPTABLE - 1) * 10}%` }}>
          <b>{MIN_ACCEPTABLE}</b> = minimum acceptable
        </span>
      </div>
      <div className="rate-hint">
        {locked
          ? (lockedHint ?? "Listen to the clip once, then slide to score")
          : dragging
            ? "Release to save"
            : "Slide or tap to score"}
      </div>
    </div>
  );
}

/* ─── Audio problem sheet ───────────────────────────────────────────────── */

function ProblemSheet({
  problems,
  suggested,
  onPick,
  onClose,
}: {
  problems: Record<string, string>;
  suggested: string | null;
  onPick: (problem: string, note?: string) => void;
  onClose: () => void;
}) {
  const [other, setOther] = useState(false);
  const [note, setNote] = useState("");

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div className="rate-scrim" onClick={onClose}>
      <div className="rate-sheet" role="dialog" aria-label="Audio problem" onClick={(e) => e.stopPropagation()}>
        <div className="rate-sheet-handle" />
        <h2>What's wrong with this clip?</h2>
        <p>It will be skipped without a score.</p>
        {other ? (
          <>
            <textarea
              autoFocus
              placeholder="Describe the problem (optional)"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              maxLength={500}
            />
            <div className="rate-actions">
              <button className="rate-btn" onClick={() => setOther(false)}>
                Back
              </button>
              <button className="rate-btn is-primary" onClick={() => onPick("other", note.trim() || undefined)}>
                Skip this clip
              </button>
            </div>
          </>
        ) : (
          <>
            {Object.entries(problems).map(([key, label]) => {
              const Icon = PROBLEM_ICON[key] ?? CircleHelp;
              return (
                <button
                  key={key}
                  className={`rate-option ${suggested === key ? "is-suggested" : ""}`}
                  onClick={() => (key === "other" ? setOther(true) : onPick(key))}
                >
                  <Icon /> {label}
                </button>
              );
            })}
            <button className="rate-btn" style={{ marginTop: 6 }} onClick={onClose}>
              Cancel
            </button>
          </>
        )}
      </div>
    </div>
  );
}

/* ─── Full-screen states ────────────────────────────────────────────────── */

function Screen({
  icon,
  title,
  text,
  children,
}: {
  icon: ReactNode;
  title: string;
  text?: string;
  children?: ReactNode;
}) {
  return (
    <div className="rate-screen">
      <div className="rate-panel">
        <div className="rate-icon">{icon}</div>
        <h1>{title}</h1>
        {text && <p>{text}</p>}
        {children}
      </div>
    </div>
  );
}

function Intro({
  name,
  resuming,
  done,
  total,
  onStart,
}: {
  name: string;
  resuming: boolean;
  done: number;
  total: number;
  onStart: () => void;
}) {
  return (
    <div className="rate-screen">
      <div className="rate-panel">
        <div className="rate-icon">
          <Headphones />
        </div>
        <h1>{resuming ? `Welcome back, ${name}` : `Assalamu ʿalaykum, ${name}`}</h1>
        <p>
          {resuming
            ? `You've rated ${done.toLocaleString()} of ${total.toLocaleString()} clips. Pick up where you left off.`
            : `You'll hear ${total.toLocaleString()} short recordings of ض and ع. Score how correctly each one is articulated.`}
        </p>
        <ul className="rate-steps">
          <li>
            <Headphones /> <span>Find a quiet place, and use headphones if possible.</span>
          </li>
          <li>
            <Repeat /> <span>Each clip plays on repeat. The letter or word being read is shown above it.</span>
          </li>
          <li>
            <Hand />
            <span>
              Slide along the bar and let go to save a score from 1 (clearly incorrect) to 10 (fully correct).{" "}
              {MIN_ACCEPTABLE} is the minimum acceptable. Undo takes you back one clip.
            </span>
          </li>
          <li>
            <TriangleAlert />
            <span>
              If a clip won't play, is silent, or is the wrong letter, use <b>Audio problem</b> instead of
              scoring it.
            </span>
          </li>
          <li>
            <Coffee /> <span>Your progress saves after every clip. Take breaks whenever you need.</span>
          </li>
        </ul>
        <button className="rate-btn is-primary" onClick={onStart}>
          {resuming ? "Continue" : "Start rating"}
        </button>
      </div>
    </div>
  );
}
