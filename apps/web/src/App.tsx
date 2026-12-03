import {
  ArrowLeft,
  ArrowUp,
  Check,
  ChevronDown,
  Clock,
  Download,
  Github,
  Globe2,
  HeartPulse,
  History,
  Linkedin,
  ListVideo,
  Plus,
  RefreshCw,
  Rss,
  Search,
  Send,
  Settings,
  SlidersHorizontal,
  Trash2,
  Tv,
  Twitter,
  Upload,
  X
} from "lucide-react";
import { ChangeEvent, FormEvent, KeyboardEvent as ReactKeyboardEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { LinkifiedText } from "./components/LinkifiedText";
import { PlayerOverlay } from "./components/PlayerOverlay";
import { LoadingState } from "./components/LoadingState";
import { VideoCard } from "./components/VideoCard";
import { ApiError, api, getSyncKey, setSyncKey } from "./lib/api";
import {
  cacheChannels,
  cacheSettings,
  cacheVideos,
  cacheWatchLater,
  cacheWatched,
  cacheWatchedSnapshot,
  cachedFeed,
  db,
  DEFAULT_SETTINGS,
  exportLocalData,
  getCachedSettings,
  importLocalData
} from "./lib/db";
import { formatDateTime } from "./lib/format";
import { focusFirstTvElement, focusNearestTvElement, focusTvElement, type TvDirectionKey } from "./lib/tvFocus";
import type { Channel, SearchResult, SearchVideoResult, SettingsShape, Video, WatchedVideo, WatchLaterItem } from "./lib/types";
import { visibleVideos, visibleWatchLaterItems } from "./lib/videoFilter";

type TabId = "feed" | "watchLater" | "search" | "channels" | "history" | "settings";
type TvSection = "feed" | "watchLater" | "search" | "channels" | "channelFeed" | "history" | "settings";
type HealthState = "checking" | "ok" | "error";
type ChannelFeedTarget = Pick<Channel, "youtube_channel_id" | "title" | "description" | "thumbnail_url" | "custom_url" | "last_checked_at">;

const NOTICE_TIMEOUT_MS = 5000;
const tabs: Array<{ id: TabId; label: string; icon: typeof Rss }> = [
  { id: "feed", label: "Feed", icon: Rss },
  { id: "watchLater", label: "Watch Later", icon: Clock },
  { id: "search", label: "Search", icon: Search },
  { id: "channels", label: "Channels", icon: ListVideo },
  { id: "history", label: "History", icon: History },
  { id: "settings", label: "Settings", icon: Settings }
];
const FEED_PAGE_SIZE = 20;
const HISTORY_PAGE_SIZE = 20;
const CHANNEL_PAGE_SIZE = 10;
const RESUME_SYNC_THROTTLE_MS = 3_000;
const NATIVE_RESUME_EVENT = "gotube:native-resume";

function describeError(cause: unknown) {
  if (cause instanceof ApiError && cause.status === 401) {
    return "Enter the private sync key in Settings before using GoTube data.";
  }
  if (cause instanceof Error) {
    return cause.message;
  }
  return "Something went wrong.";
}

function videoFromSearch(result: SearchVideoResult): Video {
  return {
    youtube_video_id: result.youtube_video_id,
    youtube_channel_id: result.youtube_channel_id,
    title: result.title,
    description: result.description,
    thumbnail_url: result.thumbnail_url,
    published_at: result.published_at,
    channel_title: result.channel_title,
    duration_seconds: result.duration_seconds,
    is_short: result.is_short
  };
}

function cursorFromVideos(videos: Video[]) {
  const video = videos[videos.length - 1];
  return video?.published_at ? `${video.published_at}|${video.youtube_video_id}` : null;
}

function appendUniqueVideos(current: Video[], next: Video[]) {
  const visibleCurrent = visibleVideos(current);
  const seen = new Set(visibleCurrent.map((video) => video.youtube_video_id));
  return [...visibleCurrent, ...visibleVideos(next).filter((video) => !seen.has(video.youtube_video_id))];
}

function withWatchedState(video: Video, watched?: WatchedVideo): Video {
  if (!watched) {
    return video;
  }
  return {
    ...video,
    watched_at: watched.watched_at,
    progress_seconds: watched.progress_seconds,
    completed: watched.completed
  };
}

function activateRowWithKeyboard(event: ReactKeyboardEvent<HTMLElement>, action: () => void) {
  if (event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    action();
  }
}

function useGoTubeData() {
  const [settings, setSettingsState] = useState<SettingsShape>(DEFAULT_SETTINGS);
  const [channels, setChannels] = useState<Channel[]>([]);
  const [feed, setFeed] = useState<Video[]>([]);
  const [feedCursor, setFeedCursor] = useState<string | null>(null);
  const [feedHasMore, setFeedHasMore] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [watchLater, setWatchLater] = useState<WatchLaterItem[]>([]);
  const [watchedVideos, setWatchedVideos] = useState<WatchedVideo[]>([]);
  const historyVideos = useMemo(
    () => visibleVideos(
      [...watchedVideos]
        .sort((a, b) => (b.watched_at ?? "").localeCompare(a.watched_at ?? ""))
        .map((item) => withWatchedState(item.video ?? {
          youtube_video_id: item.youtube_video_id,
          youtube_channel_id: "",
          title: "Metadata unavailable",
          description: "GoTube has saved playback history for this video."
        }, item))
    ),
    [watchedVideos]
  );
  const [cacheReady, setCacheReady] = useState(false);
  const [initialLoading, setInitialLoading] = useState(true);
  const [initialError, setInitialError] = useState("");
  const [health, setHealth] = useState<HealthState>("checking");
  const [notice, setNoticeState] = useState("");
  const [noticeToken, setNoticeToken] = useState(0);
  const [busy, setBusy] = useState(false);
  const [backendSyncing, setBackendSyncing] = useState(false);
  const [feedRefreshing, setFeedRefreshing] = useState(false);
  const startupReadyRef = useRef(false);
  const backendSyncInFlightRef = useRef<Promise<boolean> | null>(null);
  const backendSyncQueueRef = useRef<Promise<void>>(Promise.resolve());
  const lastBackendSyncAtRef = useRef(0);
  const foregroundOperationCountRef = useRef(0);
  const backendSyncUiCountRef = useRef(0);
  const watchLaterOperationQueueRef = useRef<Promise<void>>(Promise.resolve());
  const watchedOperationQueueRef = useRef<Promise<void>>(Promise.resolve());

  const setNotice = useCallback((message: string) => {
    setNoticeState(message);
    setNoticeToken((token) => token + 1);
  }, []);

  const enqueueWatchLaterOperation = useCallback(<T,>(operation: () => Promise<T>) => {
    const result = watchLaterOperationQueueRef.current.then(operation, operation);
    watchLaterOperationQueueRef.current = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  }, []);

  const enqueueWatchedOperation = useCallback(<T,>(operation: () => Promise<T>) => {
    const result = watchedOperationQueueRef.current.then(operation, operation);
    watchedOperationQueueRef.current = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  }, []);

  const beginForegroundOperation = useCallback(() => {
    let finished = false;
    foregroundOperationCountRef.current += 1;
    setBusy(true);
    return () => {
      if (finished) {
        return;
      }
      finished = true;
      foregroundOperationCountRef.current = Math.max(0, foregroundOperationCountRef.current - 1);
      if (!foregroundOperationCountRef.current) {
        setBusy(false);
      }
    };
  }, []);

  const beginBackendSyncUi = useCallback(() => {
    let finished = false;
    const finishForegroundOperation = beginForegroundOperation();
    backendSyncUiCountRef.current += 1;
    setBackendSyncing(true);
    return () => {
      if (finished) {
        return;
      }
      finished = true;
      backendSyncUiCountRef.current = Math.max(0, backendSyncUiCountRef.current - 1);
      if (!backendSyncUiCountRef.current) {
        setBackendSyncing(false);
      }
      finishForegroundOperation();
    };
  }, [beginForegroundOperation]);

  useEffect(() => {
    if (!notice) {
      return;
    }

    const timeout = window.setTimeout(() => setNoticeState(""), NOTICE_TIMEOUT_MS);
    return () => window.clearTimeout(timeout);
  }, [notice, noticeToken]);

  const refreshHealth = useCallback(async () => {
    try {
      await api.health();
      setHealth("ok");
    } catch {
      setHealth("error");
    }
  }, []);

  const loadCached = useCallback(async () => {
    const cachedSettings = await getCachedSettings();
    const [cachedChannels, cachedVideos, cachedWatchLater, cachedWatched] = await Promise.all([
      db.channels.toArray(),
      cachedFeed(cachedSettings, FEED_PAGE_SIZE + 1),
      db.watchLater.toArray(),
      db.watchedVideos.toArray()
    ]);
    const cachedPage = cachedVideos.slice(0, FEED_PAGE_SIZE);
    setSettingsState(cachedSettings);
    setChannels(cachedChannels.filter((channel) => !channel.hidden));
    setFeed(cachedPage);
    setFeedCursor(cursorFromVideos(cachedPage));
    setFeedHasMore(cachedVideos.length > FEED_PAGE_SIZE);
    setWatchLater(visibleWatchLaterItems(cachedWatchLater));
    const cachedHistoryVideos = await db.videos.bulkGet(cachedWatched.map((item) => item.youtube_video_id));
    setWatchedVideos(cachedWatched.map((item, index) => ({
      ...item,
      video: cachedHistoryVideos[index] ?? item.video
    })));
    return cachedSettings;
  }, []);

  const refreshFeed = useCallback(async (nextSettings: SettingsShape) => {
    const response = await api.feed(nextSettings, { limit: FEED_PAGE_SIZE });
    const videos = visibleVideos(response.videos);
    setFeed(videos);
    setFeedCursor(response.nextCursor);
    setFeedHasMore(response.hasMore);
    await cacheVideos(response.videos);
    return videos;
  }, []);

  const refreshRemote = useCallback(
    (settingsOverride?: SettingsShape, silent = false, manageBusy = true, coalesce = false) => {
      if (coalesce && backendSyncInFlightRef.current) {
        return backendSyncInFlightRef.current;
      }

      const finishSyncUi = manageBusy ? beginBackendSyncUi() : null;

      const runSync = async () => {
        try {
          const remoteSettings = await api.getSettings();
          const nextSettings = { ...(settingsOverride ?? settings), ...remoteSettings.settings };
          setSettingsState(nextSettings);
          await cacheSettings(nextSettings);

          const [channelResponse, feedResponse] = await Promise.all([
            api.listChannels(),
            api.feed(nextSettings, { limit: FEED_PAGE_SIZE }),
            enqueueWatchedOperation(async () => {
              const response = await api.watched();
              await cacheVideos(response.items.flatMap((item) => item.video ? [item.video] : []));
              const cachedHistoryVideos = await db.videos.bulkGet(response.items.map((item) => item.youtube_video_id));
              response.items = response.items.map((item, index) => ({
                ...item,
                video: cachedHistoryVideos[index] ?? item.video
              }));
              await cacheWatchedSnapshot(response.items);
              setWatchedVideos(response.items);
            }),
            enqueueWatchLaterOperation(async () => {
              const response = await api.watchLater();
              const watchLaterItems = await cacheWatchLater(response.items);
              setWatchLater(watchLaterItems);
            })
          ]);
          setChannels(channelResponse.channels);
          const feedVideos = visibleVideos(feedResponse.videos);
          await cacheVideos(feedResponse.videos);
          setFeed(feedVideos);
          setFeedCursor(feedResponse.nextCursor);
          setFeedHasMore(feedResponse.hasMore);
          await cacheChannels(channelResponse.channels);
          lastBackendSyncAtRef.current = Date.now();
          setInitialError("");
          if (!silent) {
            setNotice("Saved data synced with GoTube.");
          }
          return true;
        } catch (cause) {
          if (!silent) {
            setNotice(describeError(cause));
          }
          return false;
        } finally {
          finishSyncUi?.();
        }
      };

      const operation = backendSyncQueueRef.current.then(runSync, runSync);
      backendSyncQueueRef.current = operation.then(
        () => undefined,
        () => undefined
      );

      backendSyncInFlightRef.current = operation;
      void operation.then(
        () => {
          if (backendSyncInFlightRef.current === operation) {
            backendSyncInFlightRef.current = null;
          }
        },
        () => {
          if (backendSyncInFlightRef.current === operation) {
            backendSyncInFlightRef.current = null;
          }
        }
      );
      return operation;
    },
    [beginBackendSyncUi, enqueueWatchedOperation, enqueueWatchLaterOperation, settings, setNotice]
  );

  const loadOlderFeed = useCallback(async () => {
    if (!feedCursor || loadingOlder) {
      return;
    }

    setLoadingOlder(true);
    try {
      const response = await api.feed(settings, { limit: FEED_PAGE_SIZE, before: feedCursor });
      const videos = visibleVideos(response.videos);
      setFeed((items) => appendUniqueVideos(items, videos));
      setFeedCursor(response.nextCursor);
      setFeedHasMore(response.hasMore);
      await cacheVideos(response.videos);
      if (!videos.length) {
        setNotice("No older synced videos found.");
      }
    } catch (cause) {
      setNotice(describeError(cause));
    } finally {
      setLoadingOlder(false);
    }
  }, [feedCursor, loadingOlder, settings]);

  useEffect(() => {
    let cancelled = false;
    startupReadyRef.current = false;
    const timeout = window.setTimeout(() => {
      if (!cancelled) {
        setInitialLoading(false);
        setInitialError("Loading is taking longer than expected. Try Sync Saved Data again.");
      }
    }, 15000);

    void (async () => {
      let cachedSettings = DEFAULT_SETTINGS;
      try {
        try {
          cachedSettings = await loadCached();
        } catch {
          // A damaged or unavailable local cache must not prevent a fresh backend pull.
        } finally {
          if (!cancelled) setCacheReady(true);
        }
        if (cancelled) {
          return;
        }
        await refreshHealth();
        if (!cancelled && getSyncKey()) {
          const loaded = await refreshRemote(cachedSettings, true, false, true);
          if (!cancelled && !loaded) setInitialError("Saved data could not load. Check your connection and try Sync Saved Data again.");
        }
      } finally {
        window.clearTimeout(timeout);
        if (!cancelled) {
          setInitialLoading(false);
          startupReadyRef.current = true;
        }
      }
    })();

    return () => {
      cancelled = true;
      window.clearTimeout(timeout);
      startupReadyRef.current = false;
    };
  }, []);

  useEffect(() => {
    function syncWhenActive() {
      if (
        !startupReadyRef.current ||
        !getSyncKey() ||
        document.visibilityState !== "visible" ||
        foregroundOperationCountRef.current > 0 ||
        backendSyncInFlightRef.current ||
        Date.now() - lastBackendSyncAtRef.current < RESUME_SYNC_THROTTLE_MS
      ) {
        return;
      }
      void refreshRemote(settings, true, false, true);
    }

    function onVisibilityChange() {
      if (document.visibilityState === "visible") {
        syncWhenActive();
      }
    }

    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("pageshow", syncWhenActive);
    window.addEventListener("focus", syncWhenActive);
    window.addEventListener("online", syncWhenActive);
    window.addEventListener(NATIVE_RESUME_EVENT, syncWhenActive);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("pageshow", syncWhenActive);
      window.removeEventListener("focus", syncWhenActive);
      window.removeEventListener("online", syncWhenActive);
      window.removeEventListener(NATIVE_RESUME_EVENT, syncWhenActive);
    };
  }, [refreshRemote, settings]);

  const updateSetting = useCallback(
    async <K extends keyof SettingsShape>(key: K, value: SettingsShape[K]) => {
      const nextSettings = { ...settings, [key]: value };
      setSettingsState(nextSettings);
      await cacheSettings(nextSettings);
      try {
        await api.putSetting(key, value);
        await refreshFeed(nextSettings);
        setNotice("Setting saved.");
      } catch (cause) {
        setNotice(getSyncKey() ? describeError(cause) : "Setting saved locally. Add a sync key to sync it.");
      }
    },
    [refreshFeed, settings]
  );

  const syncBackend = useCallback(async () => {
    if (foregroundOperationCountRef.current > 0) {
      return;
    }
    await refreshRemote(settings);
  }, [refreshRemote, settings]);

  const syncAll = useCallback(async () => {
    if (foregroundOperationCountRef.current > 0) {
      return;
    }
    const finishForegroundOperation = beginForegroundOperation();
    setFeedRefreshing(true);
    try {
      const channelResponse = await api.listChannels();
      let refreshedChannels = 0;
      let failedChannels = 0;
      for (const channel of channelResponse.channels) {
        try {
          await api.syncChannel(channel.youtube_channel_id);
          refreshedChannels += 1;
        } catch {
          failedChannels += 1;
        }
      }
      const refreshed = await refreshRemote(settings, true, false);
      if (!refreshed) {
        setNotice("Feed refresh finished, but saved data could not reload.");
      } else if (!channelResponse.channels.length) {
        setNotice("No saved channels to refresh.");
      } else if (failedChannels) {
        setNotice(`Feed refreshed for ${refreshedChannels} channels; ${failedChannels} failed.`);
      } else {
        setNotice(`Feed refreshed from YouTube for ${refreshedChannels} channels.`);
      }
    } catch (cause) {
      setNotice(describeError(cause));
    } finally {
      setFeedRefreshing(false);
      finishForegroundOperation();
    }
  }, [beginForegroundOperation, refreshRemote, settings, setNotice]);

  const syncOne = useCallback(
    async (youtubeChannelId: string) => {
      if (foregroundOperationCountRef.current > 0) {
        return;
      }
      const finishForegroundOperation = beginForegroundOperation();
      try {
        await api.syncChannel(youtubeChannelId);
        await refreshRemote(settings);
        setNotice("Channel synced.");
      } catch (cause) {
        setNotice(describeError(cause));
      } finally {
        finishForegroundOperation();
      }
    },
    [beginForegroundOperation, refreshRemote, settings]
  );

  const addWatchLater = useCallback(
    async (video: Video) => {
      try {
        await enqueueWatchLaterOperation(async () => {
          await api.addWatchLater(video.youtube_video_id);
          const response = await api.watchLater();
          await cacheVideos([video]);
          const watchLaterItems = await cacheWatchLater(response.items);
          setWatchLater(watchLaterItems);
        });
        setNotice("Added to Watch Later.");
      } catch (cause) {
        setNotice(describeError(cause));
      }
    },
    [enqueueWatchLaterOperation, setNotice]
  );

  const removeWatchLater = useCallback(async (video: Video) => {
    try {
      await enqueueWatchLaterOperation(async () => {
        await api.removeWatchLater(video.youtube_video_id);
        const response = await api.watchLater();
        const watchLaterItems = await cacheWatchLater(response.items);
        setWatchLater(watchLaterItems);
      });
      setNotice("Removed from Watch Later.");
    } catch (cause) {
      setNotice(describeError(cause));
    }
  }, [enqueueWatchLaterOperation, setNotice]);

  const markWatched = useCallback(async (video: Video, progressSeconds = video.duration_seconds ?? 0, completed = true) => {
      try {
        await enqueueWatchedOperation(async () => {
          const response = await api.markWatched(video.youtube_video_id, progressSeconds, completed);
          await cacheVideos([video]);
          await cacheWatched(video.youtube_video_id, response.watched.progress_seconds ?? progressSeconds, response.watched.completed ?? completed, video);
          setWatchedVideos((items) => [
            ...items.filter((item) => item.youtube_video_id !== video.youtube_video_id),
            { ...response.watched, video }
          ]);
          setFeed((items) =>
            items.map((item) =>
              item.youtube_video_id === video.youtube_video_id
                ? {
                    ...item,
                    watched_at: response.watched.watched_at,
                    progress_seconds: response.watched.progress_seconds,
                    completed: response.watched.completed
                  }
                : item
            )
          );
        });
        setNotice(completed ? "Marked watched." : "Progress saved.");
      } catch (cause) {
        setNotice(describeError(cause));
      }
  }, [enqueueWatchedOperation, setNotice]);

  const saveProgress = useCallback(async (video: Video, progressSeconds: number, completed = false) => {
    await enqueueWatchedOperation(async () => {
      try {
        const response = await api.markWatched(video.youtube_video_id, progressSeconds, completed);
        await cacheVideos([video]);
        await cacheWatched(video.youtube_video_id, response.watched.progress_seconds ?? progressSeconds, response.watched.completed ?? completed, video);
        setWatchedVideos((items) => [
          ...items.filter((item) => item.youtube_video_id !== video.youtube_video_id),
          { ...response.watched, video }
        ]);
        setFeed((items) =>
          items.map((item) =>
            item.youtube_video_id === video.youtube_video_id
              ? {
                  ...item,
                  watched_at: response.watched.watched_at,
                  progress_seconds: response.watched.progress_seconds,
                  completed: response.watched.completed
                }
              : item
          )
        );
      } catch {
        await cacheWatched(video.youtube_video_id, progressSeconds, completed, video);
        setWatchedVideos((items) => [
          ...items.filter((item) => item.youtube_video_id !== video.youtube_video_id),
          { youtube_video_id: video.youtube_video_id, watched_at: new Date().toISOString(), progress_seconds: progressSeconds, completed, video }
        ]);
      }
    });
  }, [enqueueWatchedOperation]);

  return {
    settings,
    channels,
    feed,
    feedHasMore,
    loadingOlder,
    watchLater,
    watchedVideos,
    historyVideos,
    cacheReady,
    initialLoading,
    initialError,
    health,
    notice,
    busy,
    backendSyncing,
    feedRefreshing,
    setNotice,
    refreshHealth,
    refreshRemote,
    loadOlderFeed,
    updateSetting,
    syncBackend,
    syncAll,
    syncOne,
    addWatchLater,
    removeWatchLater,
    markWatched,
    saveProgress
  };
}

function EmptyState({ title, body }: { title: string; body: string }) {
  return (
    <div className="emptyState">
      <h3>{title}</h3>
      <p>{body}</p>
    </div>
  );
}

function PersonalFooter({ tvMode = false }: { tvMode?: boolean }) {
  const links = [
    { href: "https://thomasdevito.me/", label: "Thomas DeVito website", icon: Globe2 },
    { href: "https://x.com/thomasfdevito", label: "Thomas DeVito on X", icon: Twitter },
    { href: "https://t.me/doubting_tom", label: "Thomas DeVito on Telegram", icon: Send },
    { href: "https://www.linkedin.com/in/tdevito", label: "Thomas DeVito on LinkedIn", icon: Linkedin },
    { href: "https://github.com/tommyd2377", label: "Thomas DeVito on GitHub", icon: Github }
  ];

  return (
    <footer className={tvMode ? "personalFooter tvPersonalFooter" : "personalFooter"}>
      <p>Presented by Thomas DeVito</p>
      <div className="personalFooterLinks">
        {links.map((link) => {
          const Icon = link.icon;
          return (
            <a key={link.href} href={link.href} target="_blank" rel="noopener noreferrer" aria-label={link.label}>
              <Icon aria-hidden="true" />
            </a>
          );
        })}
      </div>
      <div className="madeInNyc">
        Made with <span aria-hidden="true">&hearts;</span> in NYC
      </div>
    </footer>
  );
}

type TvKeyboardTarget = "search" | "syncKey";

const tvKeyboardRows = [
  ["1", "2", "3", "4", "5", "6", "7", "8", "9", "0"],
  ["q", "w", "e", "r", "t", "y", "u", "i", "o", "p"],
  ["a", "s", "d", "f", "g", "h", "j", "k", "l"],
  ["z", "x", "c", "v", "b", "n", "m"],
  ["-", "_", ".", "@", "/", ":", "+", "=", "#", "!", "?", "&"]
];

function TvKeyboardOverlay({
  title,
  value,
  password = false,
  onChange,
  onClose
}: {
  title: string;
  value: string;
  password?: boolean;
  onChange: (value: string) => void;
  onClose: () => void;
}) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [shift, setShift] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const displayValue = password && !showPassword ? "•".repeat(value.length) : value;

  useEffect(() => {
    window.setTimeout(() => {
      if (rootRef.current) {
        focusFirstTvElement(rootRef.current);
      }
    }, 50);
  }, []);

  function addCharacter(character: string) {
    onChange(`${value}${character}`);
  }

  return (
    <div className="tvKeyboardBackdrop">
      <div className="tvKeyboardOverlay" ref={rootRef} role="dialog" aria-label={title}>
        <div className="tvKeyboardHeader">
          <div>
            <p className="eyebrow">{title}</p>
            <div className="tvKeyboardValue" aria-label={title}>
              {displayValue || <span>{password ? "Sync key" : "Search"}</span>}
            </div>
          </div>
          <button className="secondaryButton" type="button" onClick={onClose} data-tv-focusable="true">
            Done
          </button>
        </div>

        <div className="tvKeyboardRows">
          {tvKeyboardRows.map((row) => (
            <div className="tvKeyboardRow" key={row.join("")}>
              {row.map((key) => {
                const character = shift && /^[a-z]$/.test(key) ? key.toUpperCase() : key;
                return (
                  <button
                    className="tvKeyboardKey"
                    key={key}
                    type="button"
                    onClick={() => addCharacter(character)}
                    data-tv-focusable="true"
                  >
                    {character}
                  </button>
                );
              })}
            </div>
          ))}
          <div className="tvKeyboardRow tvKeyboardActions">
            <button className={shift ? "tvKeyboardKey active" : "tvKeyboardKey"} type="button" onClick={() => setShift((value) => !value)} data-tv-focusable="true">
              Shift
            </button>
            <button className="tvKeyboardKey wide" type="button" onClick={() => addCharacter(" ")} data-tv-focusable="true">
              Space
            </button>
            <button className="tvKeyboardKey" type="button" onClick={() => onChange(value.slice(0, -1))} data-tv-focusable="true">
              Delete
            </button>
            <button className="tvKeyboardKey" type="button" onClick={() => onChange("")} data-tv-focusable="true">
              Clear
            </button>
            {password ? (
              <button className="tvKeyboardKey" type="button" onClick={() => setShowPassword((value) => !value)} data-tv-focusable="true">
                {showPassword ? "Hide" : "Show"}
              </button>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}

function DesktopApp() {
  const data = useGoTubeData();
  useEffect(() => {
    if (data.cacheReady) window.dispatchEvent(new Event("gotube:app-ready"));
  }, [data.cacheReady]);
  const [activeTab, setActiveTab] = useState<TabId>("feed");
  const [historyVisibleCount, setHistoryVisibleCount] = useState(HISTORY_PAGE_SIZE);
  const [showBackToTop, setShowBackToTop] = useState(false);
  const [selectedVideo, setSelectedVideo] = useState<Video | null>(null);
  const [searchType, setSearchType] = useState<"video" | "channel">("video");
  const [query, setQuery] = useState("");
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const [results, setResults] = useState<SearchResult[]>([]);
  const [searching, setSearching] = useState(false);
  const [addingChannelId, setAddingChannelId] = useState<string | null>(null);
  const [selectedChannel, setSelectedChannel] = useState<ChannelFeedTarget | null>(null);
  const [channelFeed, setChannelFeed] = useState<Video[]>([]);
  const [channelFeedCursor, setChannelFeedCursor] = useState<string | null>(null);
  const [channelFeedHasMore, setChannelFeedHasMore] = useState(false);
  const [channelFeedLoading, setChannelFeedLoading] = useState(false);
  const [bulkImportDraft, setBulkImportDraft] = useState("");
  const [bulkImporting, setBulkImporting] = useState(false);
  const [syncKeyDraft, setSyncKeyDraft] = useState(getSyncKey());
  const [showSyncKey, setShowSyncKey] = useState(false);
  const watchLaterVideos = useMemo(() => data.watchLater.map((item) => item.video), [data.watchLater]);
  const watchedById = useMemo(
    () => new Map(data.watchedVideos.map((item) => [item.youtube_video_id, item])),
    [data.watchedVideos]
  );
  const selectedChannelSaved = useMemo(
    () => Boolean(selectedChannel && data.channels.some((channel) => channel.youtube_channel_id === selectedChannel.youtube_channel_id)),
    [data.channels, selectedChannel]
  );

  useEffect(() => {
    function onScroll() {
      setShowBackToTop(window.scrollY > 420);
    }

    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);

  function playVideo(video: Video) {
    setSelectedVideo(withWatchedState(video, watchedById.get(video.youtube_video_id)));
  }

  async function loadChannelFeed(channel: ChannelFeedTarget, pageToken: string | null = null) {
    setChannelFeedLoading(true);
    try {
      const response = await api.syncChannelPage(channel.youtube_channel_id, {
        limit: CHANNEL_PAGE_SIZE,
        pageToken
      });
      const videos = visibleVideos(response.videos);
      setChannelFeed((items) => (pageToken ? appendUniqueVideos(items, videos) : videos));
      setChannelFeedCursor(response.nextPageToken);
      setChannelFeedHasMore(response.hasMore);
      await cacheVideos(response.videos);
      if (!videos.length && !pageToken) {
        data.setNotice("No regular videos found on the first channel page.");
      }
    } catch (cause) {
      data.setNotice(describeError(cause));
    } finally {
      setChannelFeedLoading(false);
    }
  }

  async function openChannelFeed(channel: ChannelFeedTarget) {
    setActiveTab("feed");
    setSelectedChannel(channel);
    setChannelFeed([]);
    setChannelFeedCursor(null);
    setChannelFeedHasMore(false);
    await loadChannelFeed(channel);
  }

  async function openVideoChannel(video: Video) {
    const savedChannel = data.channels.find((channel) => channel.youtube_channel_id === video.youtube_channel_id);
    setSelectedVideo(null);
    await openChannelFeed(
      savedChannel ?? {
        youtube_channel_id: video.youtube_channel_id,
        title: video.channel_title ?? "Saved channel",
        description: null,
        thumbnail_url: video.channel_thumbnail_url ?? null,
        custom_url: null,
        last_checked_at: null
      }
    );
  }

  function returnToMainFeed() {
    setSelectedChannel(null);
    setChannelFeed([]);
    setChannelFeedCursor(null);
    setChannelFeedHasMore(false);
  }

  async function onSearch(event: FormEvent) {
    event.preventDefault();
    if (!query.trim()) {
      setResults([]);
      return;
    }

    if (searching) return;
    setSearching(true);
    try {
      const response = await api.search(query.trim(), searchType);
      setResults(response.results);
      data.setNotice("Search complete.");
    } catch (cause) {
      data.setNotice(describeError(cause));
    } finally {
      setSearching(false);
    }
  }

  async function addChannel(youtubeChannelId: string) {
    setAddingChannelId(youtubeChannelId);
    try {
      await api.addChannel(youtubeChannelId);
      await api.syncChannel(youtubeChannelId);
      await data.refreshRemote(data.settings);
      if (selectedChannel?.youtube_channel_id === youtubeChannelId) {
        await loadChannelFeed(selectedChannel);
      }
      data.setNotice("Channel added and synced.");
    } catch (cause) {
      data.setNotice(describeError(cause));
    } finally {
      setAddingChannelId(null);
    }
  }

  async function removeChannel(youtubeChannelId: string) {
    try {
      await api.removeChannel(youtubeChannelId);
      await data.refreshRemote(data.settings);
      if (selectedChannel?.youtube_channel_id === youtubeChannelId) {
        returnToMainFeed();
      }
      data.setNotice("Channel removed from GoTube.");
    } catch (cause) {
      data.setNotice(describeError(cause));
    }
  }

  async function bulkImportChannels() {
    const entries = Array.from(
      new Set(
        bulkImportDraft
          .split(/[\n,]+/)
          .map((entry) => entry.trim())
          .filter(Boolean)
      )
    );

    if (!entries.length) {
      data.setNotice("Paste at least one channel @handle or URL to import.");
      return;
    }

    setBulkImporting(true);
    const failed: string[] = [];
    let imported = 0;

    for (const entry of entries) {
      try {
        const response = await api.search(entry, "channel");
        const channel = response.results.find((result) => result.type === "channel");
        if (!channel) {
          throw new Error("No channel result found.");
        }
        await api.addChannel(channel.youtube_channel_id);
        await api.syncChannel(channel.youtube_channel_id);
        imported += 1;
        data.setNotice(`Imported ${imported}/${entries.length}: ${channel.title}`);
      } catch {
        failed.push(entry);
      }
    }

    await data.refreshRemote(data.settings, true);
    setBulkImporting(false);
    setBulkImportDraft("");
    data.setNotice(
      failed.length
        ? `Imported ${imported}/${entries.length} channels. Failed: ${failed.join(", ")}`
        : `Imported ${imported} channels.`
    );
  }

  async function saveSyncKey(event: FormEvent) {
    event.preventDefault();
    setSyncKey(syncKeyDraft);
    await data.refreshRemote(data.settings);
  }

  async function exportData() {
    const payload = await exportLocalData();
    const url = URL.createObjectURL(new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = `gotube-export-${new Date().toISOString().slice(0, 10)}.json`;
    link.click();
    URL.revokeObjectURL(url);
  }

  async function importData(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) {
      return;
    }
    const text = await file.text();
    await importLocalData(JSON.parse(text));
    await data.refreshRemote(data.settings);
    data.setNotice("Local data imported.");
    event.target.value = "";
  }

  return (
    <div className="appShell">
      <header className="appHeader">
        <button
          className="brandHomeButton"
          type="button"
          onClick={() => {
            setActiveTab("feed");
            returnToMainFeed();
          }}
          aria-label="Go to Feed"
        >
          <div className="brandMark">
            <img className="brandMarkImage" src="/brand/gotube-icon.svg" alt="" aria-hidden="true" />
          </div>
          <div>
            <h1>
              <img src="/brand/gotube-wordmark.svg" alt="GoTube" width="135" height="28" style={{ display: "block", width: "auto", height: "1.1em" }} />
            </h1>
            <p>Intentional YouTube, private subscriptions, <span className="brandTaglineEnding">no recommendations.</span></p>
          </div>
        </button>
        <a className="tvLink" href="/tv">
          <Tv aria-hidden="true" />
          TV
        </a>
      </header>

      <nav className="tabBar" aria-label="GoTube sections">
        {tabs.map((tab) => {
          const Icon = tab.icon;
          return (
            <button
              key={tab.id}
              className={activeTab === tab.id && (tab.id !== "feed" || !selectedChannel) ? "tab active" : "tab"}
              onClick={() => {
                setActiveTab(tab.id);
                if (tab.id === "history") {
                  setHistoryVisibleCount(HISTORY_PAGE_SIZE);
                }
                if (tab.id === "feed") {
                  returnToMainFeed();
                }
              }}
            >
              <Icon aria-hidden="true" />
              {tab.label}
            </button>
          );
        })}
      </nav>

      {data.notice ? <div className="notice" role="status">{data.notice}</div> : null}

      <main className="content">
        {activeTab === "feed" ? (
          <section>
            <div className="sectionHeader">
              <div>
                {selectedChannel ? (
                  <button className="backLinkButton" type="button" onClick={returnToMainFeed}>
                    <ArrowLeft aria-hidden="true" />
                    All Feed
                  </button>
                ) : null}
                <h2>{selectedChannel ? selectedChannel.title : "Feed"}</h2>
                <p>
                  {selectedChannel
                    ? "Newest uploads from this channel only. Show more to keep going back."
                    : "Reverse-chronological uploads from your saved channels only. GoTube shows 20 at a time."}
                </p>
              </div>
              {selectedChannel ? (
                <div className="buttonRow sectionActions">
                  {selectedChannelSaved ? (
                    <button
                      className="primaryButton"
                      onClick={async () => {
                        await data.syncOne(selectedChannel.youtube_channel_id);
                        await loadChannelFeed(selectedChannel);
                      }}
                      disabled={data.busy || channelFeedLoading}
                    >
                      <RefreshCw aria-hidden="true" />
                      Sync Channel
                    </button>
                  ) : (
                    <button
                      className="primaryButton"
                      onClick={() => addChannel(selectedChannel.youtube_channel_id)}
                      disabled={addingChannelId !== null}
                    >
                      {addingChannelId === selectedChannel.youtube_channel_id ? (
                        <RefreshCw className="spinIcon" aria-hidden="true" />
                      ) : (
                        <Plus aria-hidden="true" />
                      )}
                      {addingChannelId === selectedChannel.youtube_channel_id ? "Adding" : "Add Channel"}
                    </button>
                  )}
                </div>
              ) : (
                <div className="buttonRow sectionActions">
                  <button
                    className="secondaryButton"
                    onClick={() => void data.syncBackend()}
                    disabled={data.busy}
                    aria-busy={data.backendSyncing}
                    title="Pull saved settings, channels, Watch Later, and watched state from GoTube"
                  >
                    <Download aria-hidden="true" />
                    {data.backendSyncing ? "Syncing Data" : "Sync Saved Data"}
                  </button>
                  <button
                    className="primaryButton"
                    onClick={() => void data.syncAll()}
                    disabled={data.busy}
                    aria-busy={data.feedRefreshing}
                    title="Check YouTube for new uploads, then reload the GoTube feed"
                  >
                    <RefreshCw className={data.feedRefreshing ? "spinIcon" : undefined} aria-hidden="true" />
                    {data.feedRefreshing ? "Refreshing Feed" : "Refresh Feed"}
                  </button>
                </div>
              )}
            </div>
            {(selectedChannel ? channelFeedLoading && !channelFeed.length : data.initialLoading && !data.feed.length) ? (
              <LoadingState label="Loading videos…" />
            ) : !selectedChannel && data.initialError && !data.feed.length ? (
              <EmptyState title="Could not load videos" body={data.initialError} />
            ) : (selectedChannel ? channelFeed : data.feed).length ? (
              <>
                <div className="videoGrid">
                  {(selectedChannel ? channelFeed : data.feed).map((video) => (
                    <VideoCard
                      key={video.youtube_video_id}
                      video={video}
                      watched={watchedById.get(video.youtube_video_id)}
                      onPlay={playVideo}
                      onChannelOpen={openVideoChannel}
                      onWatchLater={data.addWatchLater}
                      onMarkWatched={data.markWatched}
                    />
                  ))}
                </div>
                {selectedChannel ? (
                  channelFeedHasMore ? (
                    <div className="loadMoreRow">
                      <button
                        className="secondaryButton"
                        onClick={() => selectedChannel && loadChannelFeed(selectedChannel, channelFeedCursor)}
                        disabled={channelFeedLoading || data.busy}
                      >
                        <ChevronDown aria-hidden="true" />
                        {channelFeedLoading ? "Loading More" : "Show More"}
                      </button>
                    </div>
                  ) : null
                ) : data.feedHasMore ? (
                  <div className="loadMoreRow">
                    <button className="secondaryButton" onClick={data.loadOlderFeed} disabled={data.loadingOlder || data.busy}>
                      <ChevronDown aria-hidden="true" />
                      {data.loadingOlder ? "Loading Older" : "Load Older"}
                    </button>
                  </div>
                ) : null}
              </>
            ) : (
              <>
                <EmptyState
                  title={selectedChannel ? "No regular videos found" : "No feed videos yet"}
                  body={
                    selectedChannel
                      ? "Try showing more older uploads from this channel."
                      : "Add a channel in Search or Channels, then sync it to build your private feed."
                  }
                />
                {selectedChannel && channelFeedHasMore ? (
                  <div className="loadMoreRow">
                    <button
                      className="secondaryButton"
                      onClick={() => loadChannelFeed(selectedChannel, channelFeedCursor)}
                      disabled={channelFeedLoading || data.busy}
                    >
                      <ChevronDown aria-hidden="true" />
                      {channelFeedLoading ? "Loading More" : "Show More"}
                    </button>
                  </div>
                ) : null}
              </>
            )}
          </section>
        ) : null}

        {activeTab === "watchLater" ? (
          <section>
            <div className="sectionHeader">
              <div>
                <h2>Watch Later</h2>
                <p>Your GoTube queue, stored outside YouTube account data.</p>
              </div>
            </div>
            {data.initialLoading && !watchLaterVideos.length ? (
              <LoadingState label="Loading saved videos…" />
            ) : data.initialError && !watchLaterVideos.length ? (
              <EmptyState title="Could not load saved videos" body={data.initialError} />
            ) : watchLaterVideos.length ? (
              <div className="videoGrid">
                {watchLaterVideos.map((video) => (
                  <VideoCard
                    key={video.youtube_video_id}
                    video={video}
                    watched={watchedById.get(video.youtube_video_id)}
                    onPlay={playVideo}
                    onChannelOpen={openVideoChannel}
                    onRemove={data.removeWatchLater}
                    onMarkWatched={data.markWatched}
                    showRemove
                  />
                ))}
              </div>
            ) : (
              <EmptyState title="Nothing saved" body="Use Search or Feed to add videos to Watch Later." />
            )}
          </section>
        ) : null}

        {activeTab === "history" ? (
          <section>
            <div className="sectionHeader">
              <div>
                <h2>History</h2>
                <p>Your watched and in-progress videos, most recently watched first.</p>
              </div>
            </div>
            {data.initialLoading && !data.historyVideos.length ? (
              <LoadingState label="Loading history…" />
            ) : data.initialError && !data.historyVideos.length ? (
              <EmptyState title="Could not load history" body={data.initialError} />
            ) : data.historyVideos.length ? (
              <>
                <div className="videoGrid">
                  {data.historyVideos.slice(0, historyVisibleCount).map((video) => (
                    <VideoCard
                      key={video.youtube_video_id}
                      video={video}
                      watched={watchedById.get(video.youtube_video_id)}
                      onPlay={playVideo}
                      onChannelOpen={openVideoChannel}
                      onWatchLater={data.addWatchLater}
                      onMarkWatched={data.markWatched}
                    />
                  ))}
                </div>
                {historyVisibleCount < data.historyVideos.length ? (
                  <div className="loadMoreRow">
                    <button className="secondaryButton" onClick={() => setHistoryVisibleCount((count) => count + HISTORY_PAGE_SIZE)}>
                      <ChevronDown aria-hidden="true" />
                      Load Older
                    </button>
                  </div>
                ) : null}
              </>
            ) : (
              <EmptyState title="No watch history" body="Videos you play or mark watched in GoTube appear here." />
            )}
          </section>
        ) : null}

        {activeTab === "search" ? (
          <section>
            <div className="sectionHeader">
              <div>
                <h2>Search</h2>
                <p>Search only runs when you submit. For exact matches, paste a video URL or full title, or a channel URL or @handle.</p>
              </div>
            </div>
            <form className="searchForm" onSubmit={onSearch}>
              <div className="searchInput">
                <input
                  ref={searchInputRef}
                  aria-label="Search query"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder={searchType === "channel" ? "Channel name, @handle, or URL" : "Video title or URL"}
                />
                {query ? (
                  <button
                    className="iconButton"
                    type="button"
                    aria-label="Clear search"
                    title="Clear search"
                    onClick={() => {
                      setQuery("");
                      searchInputRef.current?.focus();
                    }}
                  >
                    <X aria-hidden="true" />
                  </button>
                ) : null}
              </div>
              <div className="segmentedControl" aria-label="Search type">
                <button type="button" className={searchType === "video" ? "active" : ""} onClick={() => setSearchType("video")}>
                  Videos
                </button>
                <button type="button" className={searchType === "channel" ? "active" : ""} onClick={() => setSearchType("channel")}>
                  Channels
                </button>
              </div>
              <button className="primaryButton" type="submit" disabled={searching} aria-busy={searching}>
                <Search aria-hidden="true" />
                {searching ? "Searching…" : "Search"}
              </button>
            </form>
            {searching && !results.length ? <LoadingState label="Searching videos and channels…" /> : null}
            <div className="resultList">
              {results.map((result) =>
                result.type === "channel" ? (
                  <article
                    className="channelRow channelRowClickable"
                    key={result.youtube_channel_id}
                    role="button"
                    tabIndex={0}
                    onClick={() => openChannelFeed(result)}
                    onKeyDown={(event) => activateRowWithKeyboard(event, () => openChannelFeed(result))}
                  >
                    {result.thumbnail_url ? <img src={result.thumbnail_url} alt="" /> : <div className="avatarFallback">GT</div>}
                    <div className="channelCopy">
                      <h3>{result.title}</h3>
                      <p>
                        <LinkifiedText text={result.description} />
                      </p>
                      <span>{result.custom_url}</span>
                    </div>
                    <button
                      className="primaryButton"
                      onClick={(event) => {
                        event.stopPropagation();
                        void addChannel(result.youtube_channel_id);
                      }}
                      disabled={addingChannelId !== null}
                    >
                      {addingChannelId === result.youtube_channel_id ? (
                        <RefreshCw className="spinIcon" aria-hidden="true" />
                      ) : (
                        <Plus aria-hidden="true" />
                      )}
                      {addingChannelId === result.youtube_channel_id ? "Adding" : "Add Channel"}
                    </button>
                  </article>
                ) : (
                  <VideoCard
                    key={result.youtube_video_id}
                    video={videoFromSearch(result)}
                    watched={watchedById.get(result.youtube_video_id)}
                    onPlay={playVideo}
                    onWatchLater={data.addWatchLater}
                  />
                )
              )}
            </div>
          </section>
        ) : null}

        {activeTab === "channels" ? (
          <section>
            <div className="sectionHeader">
              <div>
                <h2>Channels</h2>
                <p>Your private subscription list. Removed channels are excluded from the feed.</p>
              </div>
            </div>
            <div className="importPanel">
              <div>
                <h3>Import channels</h3>
                <p>Paste YouTube @handles or channel URLs, one per line. GoTube adds and syncs them one at a time.</p>
              </div>
              <textarea
                value={bulkImportDraft}
                onChange={(event) => setBulkImportDraft(event.target.value)}
                placeholder="@channelhandle&#10;https://www.youtube.com/@example"
                rows={4}
              />
              <button className="primaryButton" onClick={bulkImportChannels} disabled={bulkImporting || data.busy}>
                {bulkImporting ? <RefreshCw className="spinIcon" aria-hidden="true" /> : <Upload aria-hidden="true" />}
                {bulkImporting ? "Importing" : "Import Channels"}
              </button>
            </div>
            {data.initialLoading && !data.channels.length ? (
              <LoadingState label="Loading channels…" />
            ) : data.initialError && !data.channels.length ? (
              <EmptyState title="Could not load channels" body={data.initialError} />
            ) : data.channels.length ? (
              <div className="channelList">
                {data.channels.map((channel) => (
                  <article
                    className="channelRow channelRowClickable"
                    key={channel.youtube_channel_id}
                    role="button"
                    tabIndex={0}
                    onClick={() => openChannelFeed(channel)}
                    onKeyDown={(event) => activateRowWithKeyboard(event, () => openChannelFeed(channel))}
                  >
                    {channel.thumbnail_url ? <img src={channel.thumbnail_url} alt="" /> : <div className="avatarFallback">GT</div>}
                    <div className="channelCopy">
                      <h3>{channel.title}</h3>
                      <p>
                        <LinkifiedText text={channel.description} />
                      </p>
                      <span>Last synced: {formatDateTime(channel.last_checked_at)}</span>
                    </div>
                    <div className="buttonRow">
                      <button
                        className="secondaryButton"
                        onClick={(event) => {
                          event.stopPropagation();
                          void data.syncOne(channel.youtube_channel_id);
                        }}
                      >
                        <RefreshCw aria-hidden="true" />
                        Sync
                      </button>
                      <button
                        className="dangerButton"
                        onClick={(event) => {
                          event.stopPropagation();
                          void removeChannel(channel.youtube_channel_id);
                        }}
                      >
                        <Trash2 aria-hidden="true" />
                        Remove
                      </button>
                    </div>
                  </article>
                ))}
              </div>
            ) : (
              <EmptyState title="No channels saved" body="Use Search to add channels to your GoTube subscription list." />
            )}
          </section>
        ) : null}

        {activeTab === "settings" ? (
          <section>
            <div className="sectionHeader">
              <div>
                <h2>Settings</h2>
                <p>GoTube is intentionally recommendation-free and stores its own subscriptions, queue, and watched state.</p>
              </div>
            </div>
            <div className="settingsGrid">
              <form className="settingsPanel" onSubmit={saveSyncKey}>
                <h3><label htmlFor="privateSyncKey">Private Sync Key</label></h3>
                <input
                  id="privateSyncKey"
                  type={showSyncKey ? "text" : "password"}
                  value={syncKeyDraft}
                  onChange={(event) => setSyncKeyDraft(event.target.value)}
                  placeholder="Enter GOTUBE_SYNC_KEY"
                />
                <div className="buttonRow">
                  <button
                    className="secondaryButton"
                    type="button"
                    aria-controls="privateSyncKey"
                    aria-pressed={showSyncKey}
                    onClick={() => setShowSyncKey((visible) => !visible)}
                  >
                    {showSyncKey ? "Hide Key" : "Show Key"}
                  </button>
                  <button
                    className="secondaryButton"
                    type="button"
                    disabled={!syncKeyDraft}
                    onClick={async () => {
                      try {
                        await navigator.clipboard.writeText(syncKeyDraft);
                        data.setNotice("Sync key copied.");
                      } catch {
                        data.setNotice("Could not copy the sync key. Use Show Key to copy it manually.");
                      }
                    }}
                  >
                    Copy Key
                  </button>
                </div>
                <button className="primaryButton" type="submit">
                  <Check aria-hidden="true" />
                  Save Key
                </button>
              </form>

              <div className="settingsPanel">
                <h3>Playback Memory</h3>
                <p>
                  Shorts are always hidden in GoTube. Watched videos stay in your feed with a watched or resume marker, and playback
                  progress is saved to GoTube's own database.
                </p>
              </div>

              <div className="settingsPanel">
                <h3>Local Data</h3>
                <div className="buttonRow">
                  <button className="secondaryButton" onClick={exportData}>
                    <Download aria-hidden="true" />
                    Export JSON
                  </button>
                  <label className="fileButton">
                    <Upload aria-hidden="true" />
                    Import JSON
                    <input type="file" accept="application/json" onChange={importData} />
                  </label>
                </div>
              </div>

              <div className="settingsPanel">
                <h3>Backend Status</h3>
                <p className={data.health === "ok" ? "statusOk" : "statusError"}>
                  {data.health === "checking" ? "Checking" : data.health === "ok" ? "Healthy" : "Unavailable"}
                </p>
                <button className="secondaryButton" onClick={data.refreshHealth}>
                  <HeartPulse aria-hidden="true" />
                  Check
                </button>
              </div>
            </div>
          </section>
        ) : null}
      </main>

      <PersonalFooter />

      {selectedVideo ? (
        <PlayerOverlay
          video={selectedVideo}
          onClose={() => setSelectedVideo(null)}
          onProgress={data.saveProgress}
          onChannelOpen={openVideoChannel}
        />
      ) : null}

      {showBackToTop ? (
        <button
          className="backToTopButton"
          type="button"
          onClick={() => window.scrollTo({ top: 0, behavior: "smooth" })}
          aria-label="Back to top"
        >
          <ArrowUp aria-hidden="true" />
          Top
        </button>
      ) : null}
    </div>
  );
}

function TvApp() {
  const data = useGoTubeData();
  useEffect(() => {
    if (data.cacheReady) window.dispatchEvent(new Event("gotube:app-ready"));
  }, [data.cacheReady]);
  const [section, setSection] = useState<TvSection>("feed");
  const [historyVisibleCount, setHistoryVisibleCount] = useState(HISTORY_PAGE_SIZE);
  const [selectedVideo, setSelectedVideo] = useState<Video | null>(null);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<SearchResult[]>([]);
  const [searching, setSearching] = useState(false);
  const [selectedChannel, setSelectedChannel] = useState<Channel | null>(null);
  const [channelFeed, setChannelFeed] = useState<Video[]>([]);
  const [channelFeedCursor, setChannelFeedCursor] = useState<string | null>(null);
  const [channelFeedHasMore, setChannelFeedHasMore] = useState(false);
  const [channelFeedLoading, setChannelFeedLoading] = useState(false);
  const [syncKeyDraft, setSyncKeyDraft] = useState(getSyncKey());
  const [tvKeyboardTarget, setTvKeyboardTarget] = useState<TvKeyboardTarget | null>(null);
  const [activeActionCardId, setActiveActionCardId] = useState<string | null>(null);
  const lastTvFocusRef = useRef<HTMLElement | null>(null);

  const watchLaterVideos = useMemo(() => data.watchLater.map((item) => item.video), [data.watchLater]);
  const watchedById = useMemo(
    () => new Map(data.watchedVideos.map((item) => [item.youtube_video_id, item])),
    [data.watchedVideos]
  );

  const focusSectionStart = useCallback((nextSection: TvSection = section) => {
    const root = document.querySelector<HTMLElement>(".tvShell");
    const firstInSection = root?.querySelector<HTMLElement>(`[data-tv-section='${nextSection}']`);
    if (firstInSection) {
      focusTvElement(firstInSection);
      return;
    }
    if (root) {
      focusFirstTvElement(root);
    }
  }, [section]);

  const findTvCard = useCallback((cardId: string | null) => {
    if (!cardId) {
      return null;
    }
    return (
      Array.from(document.querySelectorAll<HTMLElement>("[data-tv-card='true']")).find(
        (card) => card.dataset.tvCardId === cardId
      ) ?? null
    );
  }, []);

  const focusAfterTvPageAppend = useCallback(
    (gridName: "feed" | "channelFeed" | "history", previousCount: number, trigger: HTMLElement | null) => {
      window.requestAnimationFrame(() => {
        window.requestAnimationFrame(() => {
          const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
          if (active && active !== document.body && active !== trigger && active.dataset.tvFocusable === "true") {
            return;
          }

          const cards = Array.from(
            document.querySelectorAll<HTMLElement>(`[data-tv-grid='${gridName}'] [data-tv-card='true']`)
          );
          const sectionFallback = document.querySelector<HTMLElement>(
            `[data-tv-section='${gridName}']`
          );
          const target =
            cards[previousCount] ?? (trigger?.isConnected ? trigger : cards[cards.length - 1] ?? sectionFallback);
          if (target) {
            focusTvElement(target);
          }
        });
      });
    },
    []
  );

  const enterTvCardActions = useCallback((card: HTMLElement) => {
    const cardId = card.dataset.tvCardId;
    if (!cardId) {
      return false;
    }
    setActiveActionCardId(cardId);
    window.setTimeout(() => {
      const activeCard = findTvCard(cardId);
      if (activeCard) {
        focusFirstTvElement(activeCard);
      }
    }, 40);
    return true;
  }, [findTvCard]);

  const exitTvCardActions = useCallback((cardId: string | null = activeActionCardId) => {
    const card = findTvCard(cardId);
    setActiveActionCardId(null);
    if (card) {
      focusTvElement(card);
    }
    return Boolean(card);
  }, [activeActionCardId, findTvCard]);

  useEffect(() => {
    window.setTimeout(() => focusSectionStart(section), 60);
  }, [focusSectionStart, section]);

  useEffect(() => {
    if (!activeActionCardId) {
      return;
    }

    function onFocusIn(event: FocusEvent) {
      const target = event.target;
      if (!(target instanceof HTMLElement)) {
        return;
      }
      const card = target.closest<HTMLElement>("[data-tv-card='true']");
      if (card?.dataset.tvCardId !== activeActionCardId) {
        setActiveActionCardId(null);
      }
    }

    window.addEventListener("focusin", onFocusIn);
    return () => window.removeEventListener("focusin", onFocusIn);
  }, [activeActionCardId]);

  async function loadChannelFeed(channel: Channel, pageToken: string | null = null) {
    setChannelFeedLoading(true);
    try {
      const response = await api.syncChannelPage(channel.youtube_channel_id, {
        limit: CHANNEL_PAGE_SIZE,
        pageToken
      });
      const videos = visibleVideos(response.videos);
      setChannelFeed((items) => (pageToken ? appendUniqueVideos(items, videos) : videos));
      setChannelFeedCursor(response.nextPageToken);
      setChannelFeedHasMore(response.hasMore);
      await cacheVideos(response.videos);
      if (!videos.length && !pageToken) {
        data.setNotice("No regular videos found on the first channel page.");
      }
    } catch (cause) {
      data.setNotice(describeError(cause));
    } finally {
      setChannelFeedLoading(false);
    }
  }

  async function openChannel(channel: Channel) {
    setActiveActionCardId(null);
    setSelectedChannel(channel);
    setChannelFeed([]);
    setChannelFeedCursor(null);
    setChannelFeedHasMore(false);
    setSection("channelFeed");
    await loadChannelFeed(channel);
  }

  function backToChannels() {
    setActiveActionCardId(null);
    setSelectedChannel(null);
    setChannelFeed([]);
    setChannelFeedCursor(null);
    setChannelFeedHasMore(false);
    setSection("channels");
  }

  function openTvVideo(video: Video) {
    lastTvFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setSelectedVideo(withWatchedState(video, watchedById.get(video.youtube_video_id)));
  }

  function closeTvVideo() {
    setSelectedVideo(null);
    window.setTimeout(() => {
      if (lastTvFocusRef.current?.isConnected) {
        focusTvElement(lastTvFocusRef.current);
        return;
      }
      focusSectionStart(section);
    }, 40);
  }

  async function loadOlderTvFeed() {
    if (data.loadingOlder || data.busy) {
      return;
    }
    const previousCount = data.feed.length;
    const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    await data.loadOlderFeed();
    focusAfterTvPageAppend("feed", previousCount, trigger);
  }

  async function loadOlderChannelFeed() {
    if (!selectedChannel || !channelFeedCursor || channelFeedLoading) {
      return;
    }
    const previousCount = channelFeed.length;
    const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    await loadChannelFeed(selectedChannel, channelFeedCursor);
    focusAfterTvPageAppend("channelFeed", previousCount, trigger);
  }

  function loadOlderTvHistory() {
    const previousCount = Math.min(historyVisibleCount, data.historyVideos.length);
    if (previousCount >= data.historyVideos.length) {
      return;
    }
    const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setHistoryVisibleCount((count) => count + HISTORY_PAGE_SIZE);
    focusAfterTvPageAppend("history", previousCount, trigger);
  }

  function goToSection(nextSection: Exclude<TvSection, "channelFeed">) {
    if (nextSection === "history") {
      setHistoryVisibleCount(HISTORY_PAGE_SIZE);
    }
    setActiveActionCardId(null);
    setSelectedChannel(null);
    setChannelFeed([]);
    setChannelFeedCursor(null);
    setChannelFeedHasMore(false);
    setSection(nextSection);
  }

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (selectedVideo) {
        return;
      }

      if (tvKeyboardTarget) {
        if (["ArrowRight", "ArrowDown", "ArrowLeft", "ArrowUp"].includes(event.key)) {
          event.preventDefault();
          const root = document.querySelector<HTMLElement>(".tvKeyboardOverlay");
          if (root) {
            focusNearestTvElement(event.key as TvDirectionKey, root);
          }
          return;
        }

        if (event.key === "Enter") {
          const active = document.activeElement as HTMLElement | null;
          if (active?.dataset.tvFocusable === "true") {
            event.preventDefault();
            active.click();
          }
          return;
        }

        if (event.key === "Escape" || event.key === "Backspace") {
          event.preventDefault();
          setTvKeyboardTarget(null);
          return;
        }
      }

      const arrowKeys = ["ArrowRight", "ArrowDown", "ArrowLeft", "ArrowUp"];
      const target = event.target;
      const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      const activeCard = active?.closest<HTMLElement>("[data-tv-card='true']") ?? null;
      const activeCardId = activeCard?.dataset.tvCardId ?? null;
      const activeIsCardAction = active?.dataset.tvCardAction === "true" && activeCardId === activeActionCardId;

      if (target instanceof HTMLInputElement && !arrowKeys.includes(event.key)) {
        return;
      }

      if (activeIsCardAction && arrowKeys.includes(event.key)) {
        event.preventDefault();

        if (event.key === "ArrowUp") {
          exitTvCardActions(activeCardId);
          return;
        }

        if (event.key === "ArrowDown") {
          if (activeCard) {
            setActiveActionCardId(null);
            focusTvElement(activeCard);
            window.setTimeout(() => {
              const root = document.querySelector<HTMLElement>(".tvShell");
              if (root) {
                focusNearestTvElement("ArrowDown", root);
              }
            }, 0);
          }
          return;
        }

        if (activeCard) {
          focusNearestTvElement(event.key as TvDirectionKey, activeCard);
        }
        return;
      }

      if (arrowKeys.includes(event.key)) {
        event.preventDefault();
        const root = document.querySelector<HTMLElement>(".tvShell");
        if (root) {
          focusNearestTvElement(event.key as TvDirectionKey, root);
        }
      }

      if (event.key === "Enter") {
        if (active instanceof HTMLInputElement) {
          return;
        }
        if (active?.dataset.tvCard === "true") {
          event.preventDefault();
          enterTvCardActions(active);
          return;
        }
        if (active?.dataset.tvFocusable === "true") {
          event.preventDefault();
          active.click();
        }
      }

      if (event.key === "Escape" || event.key === "Backspace") {
        event.preventDefault();
        if (activeActionCardId && exitTvCardActions(activeActionCardId)) {
          return;
        }
        if (section === "channelFeed") {
          backToChannels();
          return;
        }
        if (section !== "feed") {
          goToSection("feed");
          return;
        }
        if (window.GoTubeNative?.exitApp) {
          window.GoTubeNative.exitApp();
          return;
        }
        focusSectionStart("feed");
      }
    }

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeActionCardId, enterTvCardActions, exitTvCardActions, focusSectionStart, section, selectedVideo, tvKeyboardTarget]);

  async function onSearch(event: FormEvent) {
    event.preventDefault();
    if (!query.trim()) {
      setResults([]);
      return;
    }
    if (searching) return;
    setSearching(true);
    try {
      const response = await api.search(query.trim(), "video");
      setResults(response.results);
      data.setNotice("Search complete.");
    } catch (cause) {
      data.setNotice(describeError(cause));
    } finally {
      setSearching(false);
    }
  }

  async function saveTvSyncKey(event: FormEvent) {
    event.preventDefault();
    setSyncKey(syncKeyDraft);
    await data.refreshRemote(data.settings);
  }

  return (
    <div className={selectedVideo ? "tvShell tvShellPlayback" : "tvShell"}>
      {selectedVideo ? (
        <PlayerOverlay video={selectedVideo} tvMode onClose={closeTvVideo} onProgress={data.saveProgress} />
      ) : (
        <>
      <header className="tvHeader">
        <button className="brandHomeButton tvBrandHomeButton" type="button" onClick={() => goToSection("feed")} aria-label="Go to Feed">
          <div className="brandMark">
            <img className="brandMarkImage" src="/brand/gotube-icon.svg" alt="" aria-hidden="true" />
          </div>
          <div>
            <p className="eyebrow tvBrandLabel">
              <img src="/brand/gotube-wordmark.svg" alt="GoTube" width="135" height="28" />
              <span>TV</span>
            </p>
            <h1>
              {section === "feed"
                ? "Feed"
                : section === "watchLater"
                  ? "Watch Later"
                  : section === "search"
                    ? "Search"
                    : section === "channelFeed"
                      ? selectedChannel?.title ?? "Channel"
                      : section === "history"
                        ? "History"
                        : section === "settings"
                          ? "Settings"
                          : "Channels"}
            </h1>
          </div>
        </button>
        <div className="tvHeaderActions">
          <a href="/" className="secondaryButton" data-tv-focusable="true">
            Standard
          </a>
          <button
            className="secondaryButton"
            type="button"
            onClick={() => {
              if (!data.busy) {
                void data.syncBackend();
              }
            }}
            aria-disabled={data.busy}
            aria-busy={data.backendSyncing}
            data-tv-focusable="true"
            title="Pull saved GoTube data from the backend"
          >
            <Download aria-hidden="true" />
            {data.backendSyncing ? "Syncing" : "Sync Data"}
          </button>
          <button
            className="primaryButton"
            type="button"
            onClick={() => {
              if (!data.busy) {
                void data.syncAll();
              }
            }}
            aria-disabled={data.busy}
            aria-busy={data.feedRefreshing}
            data-tv-focusable="true"
            title="Check YouTube for new uploads"
          >
            <RefreshCw className={data.feedRefreshing ? "spinIcon" : undefined} aria-hidden="true" />
            {data.feedRefreshing ? "Refreshing" : "Refresh Feed"}
          </button>
        </div>
      </header>

      <nav className="tvNav" aria-label="GoTube sections">
        {tabs.map((tab) => (
          <button
            key={tab.id}
            className={section === tab.id || (tab.id === "channels" && section === "channelFeed") ? "active" : ""}
            onClick={() => goToSection(tab.id)}
            data-tv-focusable="true"
            data-tv-section={tab.id}
          >
            {tab.label}
          </button>
        ))}
      </nav>

      {data.notice ? <div className="tvNotice" role="status">{data.notice}</div> : null}

      <main className="tvContent">
        {section === "feed" ? (
          data.initialLoading && !data.feed.length ? (
            <LoadingState label="Loading videos…" />
          ) : data.initialError && !data.feed.length ? (
            <EmptyState title="Could not load videos" body={data.initialError} />
          ) : data.feed.length ? (
            <>
              <div className="tvGrid" data-tv-grid="feed">
                {data.feed.map((video) => (
                  <VideoCard
                    key={video.youtube_video_id}
                    video={video}
                    watched={watchedById.get(video.youtube_video_id)}
                    tvMode
                    tvActionsActive={activeActionCardId === video.youtube_video_id}
                    onPlay={openTvVideo}
                    onWatchLater={data.addWatchLater}
                    onMarkWatched={data.markWatched}
                  />
                ))}
              </div>
              {data.feedHasMore ? (
                <div className="tvLoadMoreRow">
                  <button
                    className="secondaryButton"
                    onClick={() => void loadOlderTvFeed()}
                    aria-disabled={data.loadingOlder || data.busy}
                    aria-busy={data.loadingOlder}
                    data-tv-focusable="true"
                  >
                    <ChevronDown aria-hidden="true" />
                    {data.loadingOlder ? "Loading Older" : "Load Older"}
                  </button>
                </div>
              ) : null}
            </>
          ) : (
            <EmptyState title="No feed videos" body="Add and sync channels from the standard interface or TV search." />
          )
        ) : null}

        {section === "watchLater" ? (
          data.initialLoading && !watchLaterVideos.length ? (
            <LoadingState label="Loading saved videos…" />
          ) : data.initialError && !watchLaterVideos.length ? (
            <EmptyState title="Could not load saved videos" body={data.initialError} />
          ) : watchLaterVideos.length ? (
            <div className="tvGrid">
              {watchLaterVideos.map((video) => (
                <VideoCard
                  key={video.youtube_video_id}
                  video={video}
                  watched={watchedById.get(video.youtube_video_id)}
                  tvMode
                  tvActionsActive={activeActionCardId === video.youtube_video_id}
                  showRemove
                  onPlay={openTvVideo}
                  onRemove={data.removeWatchLater}
                  onMarkWatched={data.markWatched}
                />
              ))}
            </div>
          ) : (
            <EmptyState title="No saved videos" body="Videos you add to Watch Later appear here." />
          )
        ) : null}

        {section === "history" ? (
          data.initialLoading && !data.historyVideos.length ? (
            <LoadingState label="Loading history…" />
          ) : data.initialError && !data.historyVideos.length ? (
            <EmptyState title="Could not load history" body={data.initialError} />
          ) : data.historyVideos.length ? (
            <>
              <div className="tvGrid" data-tv-grid="history">
                {data.historyVideos.slice(0, historyVisibleCount).map((video) => (
                  <VideoCard
                    key={video.youtube_video_id}
                    video={video}
                    watched={watchedById.get(video.youtube_video_id)}
                    tvMode
                    tvActionsActive={activeActionCardId === video.youtube_video_id}
                    onPlay={openTvVideo}
                    onWatchLater={data.addWatchLater}
                    onMarkWatched={data.markWatched}
                  />
                ))}
              </div>
              {historyVisibleCount < data.historyVideos.length ? (
                <div className="tvLoadMoreRow">
                  <button className="secondaryButton" onClick={loadOlderTvHistory} data-tv-focusable="true">
                    <ChevronDown aria-hidden="true" />
                    Load Older
                  </button>
                </div>
              ) : null}
            </>
          ) : (
            <EmptyState title="No watch history" body="Videos you play or mark watched in GoTube appear here." />
          )
        ) : null}

        {section === "search" ? (
          <section>
            <form className="tvSearch" onSubmit={onSearch}>
              <div className="searchInput">
                <input
                  aria-label="Search query"
                  value={query}
                  onFocus={() => setTvKeyboardTarget("search")}
                  onClick={() => setTvKeyboardTarget("search")}
                  placeholder="Video title or URL"
                  readOnly
                  data-tv-focusable="true"
                />
                {query ? (
                  <button
                    className="iconButton"
                    type="button"
                    aria-label="Clear search"
                    title="Clear search"
                    data-tv-focusable="true"
                    onClick={() => {
                      setQuery("");
                      setTvKeyboardTarget("search");
                    }}
                  >
                    <X aria-hidden="true" />
                  </button>
                ) : null}
              </div>
              <button className="primaryButton" type="submit" aria-disabled={searching} aria-busy={searching} data-tv-focusable="true">
                <Search aria-hidden="true" />
                {searching ? "Searching…" : "Search"}
              </button>
            </form>
            {searching && !results.length ? <LoadingState label="Searching videos…" /> : null}
            <div className="tvGrid">
              {results
                .filter((result): result is SearchVideoResult => result.type === "video")
                .map((result) => (
                  <VideoCard
                    key={result.youtube_video_id}
                    video={videoFromSearch(result)}
                    watched={watchedById.get(result.youtube_video_id)}
                    tvMode
                    tvActionsActive={activeActionCardId === result.youtube_video_id}
                    onPlay={openTvVideo}
                    onWatchLater={data.addWatchLater}
                  />
                ))}
            </div>
          </section>
        ) : null}

        {section === "channels" ? (
          data.initialLoading && !data.channels.length ? (
            <LoadingState label="Loading channels…" />
          ) : data.initialError && !data.channels.length ? (
            <EmptyState title="Could not load channels" body={data.initialError} />
          ) : data.channels.length ? (
            <div className="tvChannelList">
              {data.channels.map((channel) => (
                <article
                  className="tvChannel"
                  key={channel.youtube_channel_id}
                  data-tv-focusable="true"
                  tabIndex={0}
                  role="button"
                  aria-label={`Open ${channel.title}`}
                  onClick={() => {
                    void openChannel(channel);
                  }}
                >
                  {channel.thumbnail_url ? <img src={channel.thumbnail_url} alt="" /> : <div className="avatarFallback">GT</div>}
                  <div>
                    <h3>{channel.title}</h3>
                    <p>Last synced: {formatDateTime(channel.last_checked_at)}</p>
                  </div>
                  <button
                    className="primaryButton"
                    onClick={(event) => {
                      event.stopPropagation();
                      void data.syncOne(channel.youtube_channel_id);
                    }}
                    data-tv-focusable="true"
                  >
                    <RefreshCw aria-hidden="true" />
                    Sync
                  </button>
                </article>
              ))}
            </div>
          ) : (
            <EmptyState title="No channels saved" body="Add channels in Search, then they appear here." />
          )
        ) : null}

        {section === "channelFeed" && selectedChannel ? (
          <section>
            <div className="tvSectionHeader">
              <button className="secondaryButton" onClick={backToChannels} data-tv-focusable="true" data-tv-section="channelFeed">
                <ArrowLeft aria-hidden="true" />
                Channels
              </button>
              <button
                className="primaryButton"
                aria-disabled={data.busy || channelFeedLoading}
                onClick={async () => {
                  if (data.busy || channelFeedLoading) {
                    return;
                  }
                  await data.syncOne(selectedChannel.youtube_channel_id);
                  await loadChannelFeed(selectedChannel);
                }}
                data-tv-focusable="true"
              >
                <RefreshCw aria-hidden="true" />
                {channelFeedLoading ? "Syncing" : "Sync Channel"}
              </button>
            </div>
            {channelFeedLoading && !channelFeed.length ? (
              <LoadingState label="Loading videos…" />
            ) : channelFeed.length ? (
              <>
                <div className="tvGrid" data-tv-grid="channelFeed">
                  {channelFeed.map((video) => (
                    <VideoCard
                      key={video.youtube_video_id}
                      video={video}
                      watched={watchedById.get(video.youtube_video_id)}
                      tvMode
                      tvActionsActive={activeActionCardId === video.youtube_video_id}
                      onPlay={openTvVideo}
                      onWatchLater={data.addWatchLater}
                      onMarkWatched={data.markWatched}
                    />
                  ))}
                </div>
                {channelFeedHasMore ? (
                  <div className="tvLoadMoreRow">
                    <button
                      className="secondaryButton"
                      onClick={() => void loadOlderChannelFeed()}
                      aria-disabled={channelFeedLoading}
                      aria-busy={channelFeedLoading}
                      data-tv-focusable="true"
                    >
                      <ChevronDown aria-hidden="true" />
                      {channelFeedLoading ? "Loading More" : "Show More"}
                    </button>
                  </div>
                ) : null}
              </>
            ) : (
              <>
                <EmptyState title="No regular videos found" body="Show more older uploads from this channel." />
                {channelFeedHasMore ? (
                  <div className="tvLoadMoreRow">
                    <button
                      className="secondaryButton"
                      onClick={() => void loadOlderChannelFeed()}
                      aria-disabled={channelFeedLoading}
                      aria-busy={channelFeedLoading}
                      data-tv-focusable="true"
                    >
                      <ChevronDown aria-hidden="true" />
                      {channelFeedLoading ? "Loading More" : "Show More"}
                    </button>
                  </div>
                ) : null}
              </>
            )}
          </section>
        ) : null}

        {section === "settings" ? (
          <section className="tvSettings">
            <form className="tvSettingsPanel" onSubmit={saveTvSyncKey}>
              <label className="tvFieldLabel">
                <span>Private Sync Key</span>
                <input
                  type="password"
                  value={syncKeyDraft}
                  onFocus={() => setTvKeyboardTarget("syncKey")}
                  onClick={() => setTvKeyboardTarget("syncKey")}
                  placeholder="Enter GOTUBE_SYNC_KEY"
                  autoComplete="current-password"
                  readOnly
                  data-tv-focusable="true"
                />
              </label>
              <button className="primaryButton" type="submit" data-tv-focusable="true">
                <Check aria-hidden="true" />
                Save Key
              </button>
            </form>

            <div className="tvSettingsPanel">
              <h3>Backend Status</h3>
              <p className={data.health === "ok" ? "statusOk" : "statusError"}>
                {data.health === "checking" ? "Checking" : data.health === "ok" ? "Healthy" : "Unavailable"}
              </p>
              <button className="secondaryButton" onClick={data.refreshHealth} data-tv-focusable="true">
                <HeartPulse aria-hidden="true" />
                Check
              </button>
            </div>
          </section>
        ) : null}
      </main>

      <footer className="tvFooter">
        <SlidersHorizontal aria-hidden="true" />
        Arrow keys move focus. Enter selects. Escape goes back. Space toggles playback.
      </footer>

      <PersonalFooter tvMode />

      {tvKeyboardTarget ? (
        <TvKeyboardOverlay
          title={tvKeyboardTarget === "search" ? "Search" : "Private Sync Key"}
          value={tvKeyboardTarget === "search" ? query : syncKeyDraft}
          password={tvKeyboardTarget === "syncKey"}
          onChange={tvKeyboardTarget === "search" ? setQuery : setSyncKeyDraft}
          onClose={() => setTvKeyboardTarget(null)}
        />
      ) : null}

        </>
      )}
    </div>
  );
}

export default function App() {
  return window.location.pathname.startsWith("/tv") ? <TvApp /> : <DesktopApp />;
}
