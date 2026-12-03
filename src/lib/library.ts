import { playSoon } from "../components/Players";
// Saved episodes (favorites) and the persistent play queue. Both live in the library database ("_app" blobs)
// so they survive restarts.
import { create } from "zustand";
import { api, type Episode } from "./api";
import { t } from "./i18n";
import { scheduleAutoSync } from "./sync";
import { isWatched } from "./watched";
import { useStore } from "../store";

interface Fav { id: string; at: number }
interface Library {
  favorites: Fav[];
  /** Episodes still to play after the current one, in order. */
  queue: Episode[];
  queueOpen: boolean;
  setQueueOpen: (open: boolean) => void;
}

export const useLibrary = create<Library>((set) => ({
  favorites: [],
  queue: [],
  queueOpen: false,
  setQueueOpen: (queueOpen) => set({ queueOpen }),
}));
const FAV_KEY = ["_app", "favorites"] as const;
const QUEUE_KEY = ["_app", "queue"] as const;

function persistQueue(queue: Episode[]) {
  void api.setBlob(...QUEUE_KEY, JSON.stringify(queue.map((e) => e.id))).catch(() => {});
}

export async function loadFavorites() {
  try {
    const raw = await api.getBlob(...FAV_KEY);
    if (!raw) return;
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return;
    const favorites: Fav[] = parsed
      .filter((item): item is Record<string, unknown> =>
        Boolean(item && typeof item === "object" && typeof (item as Record<string, unknown>).id === "string" && (item as Record<string, unknown>).id))
      .map((item) => ({
        id: item.id as string,
        at: typeof item.at === "number" && Number.isFinite(item.at) ? item.at : 0,
      }));
    useLibrary.setState({ favorites });
  } catch { /* none yet */ }
}

export async function loadQueue() {
  try {
    const raw = await api.getBlob(...QUEUE_KEY);
    if (!raw) return;
    const ids = JSON.parse(raw);
    if (!Array.isArray(ids) || !ids.length) return;
    const loaded = await Promise.all(ids.slice(0, 80).map((id) => (typeof id === "string" ? api.getEpisode(id).catch(() => null) : Promise.resolve(null))));
    const queue = loaded.filter((e): e is Episode => !!e);
    if (queue.length && !useLibrary.getState().queue.length) {
      useLibrary.setState({ queue });
    }
  } catch { /* none yet */ }
}

export const isFavorite = (id: string) => useLibrary.getState().favorites.some((f) => f.id === id);

export function toggleFavorite(ep: Episode, announce = true) {
  const { favorites } = useLibrary.getState();
  const on = favorites.some((f) => f.id === ep.id);
  const next = on ? favorites.filter((f) => f.id !== ep.id) : [{ id: ep.id, at: Date.now() }, ...favorites];
  useLibrary.setState({ favorites: next });
  void api.setBlob(...FAV_KEY, JSON.stringify(next));
  scheduleAutoSync();
  if (announce) useStore.getState().notify(on ? t("已取消收藏") : t("已加入收藏"));
}

/** Opens an episode and starts it (video episodes need their page open to play). */
function start(ep: Episode) {
  const s = useStore.getState();
  s.load(ep);
  s.openEpisode(ep);
  playSoon(ep.id);
}

/** Plays one episode without disturbing the user's queue (removes it from the queue if already listed). */
export function playSingle(ep: Episode) {
  const { queue } = useLibrary.getState();
  if (queue.some((q) => q.id === ep.id)) {
    const next = queue.filter((q) => q.id !== ep.id);
    useLibrary.setState({ queue: next });
    persistQueue(next);
  }
  const s = useStore.getState();
  if (s.current?.id !== ep.id) s.load(ep);
  s.openEpisode(ep);
  playSoon(ep.id);
}

/** Inserts an episode right after the current one. */
export function playNextInQueue(ep: Episode) {
  const { queue } = useLibrary.getState();
  const next = [ep, ...queue.filter((q) => q.id !== ep.id)];
  useLibrary.setState({ queue: next });
  persistQueue(next);
  useStore.getState().notify(t("已设为下一首播放"));
}

/** Appends an episode to the end of the queue. */
export function addToQueue(ep: Episode) {
  const { queue } = useLibrary.getState();
  if (queue.some((q) => q.id === ep.id)) {
    useStore.getState().notify(t("已在播放列表中"));
    return;
  }
  const next = [...queue, ep];
  useLibrary.setState({ queue: next });
  persistQueue(next);
  useStore.getState().notify(t("已加入播放列表"));
}

export function removeFromQueue(id: string) {
  const next = useLibrary.getState().queue.filter((q) => q.id !== id);
  useLibrary.setState({ queue: next });
  persistQueue(next);
}

export function moveInQueue(from: number, to: number) {
  const list = [...useLibrary.getState().queue];
  if (from < 0 || to < 0 || from >= list.length || to >= list.length || from === to) return;
  const [item] = list.splice(from, 1);
  list.splice(to, 0, item);
  useLibrary.setState({ queue: list });
  persistQueue(list);
}

export function playFromQueue(id: string) {
  const { queue } = useLibrary.getState();
  const ep = queue.find((q) => q.id === id);
  if (!ep) return;
  const next = queue.filter((q) => q.id !== id);
  useLibrary.setState({ queue: next });
  persistQueue(next);
  start(ep);
}

/** Plays the list in order, starting with the first. */
export function playAll(eps: Episode[]) {
  if (!eps.length) return;
  const rest = eps.slice(1);
  useLibrary.setState({ queue: rest });
  persistQueue(rest);
  start(eps[0]);
}

/** Called when an episode ends: moves on to the next one in the queue, if any. */
export async function playNext() {
  const { queue } = useLibrary.getState();
  if (!queue.length) {
    // 播完自动接着听 (Settings): the next newer episode of the same show not heard yet.
    const s = useStore.getState();
    const cur = s.current;
    if (!s.settings.autoNext || !cur || cur.showId === "single") return;
    const eps = await api.listEpisodes(cur.showId).catch(() => [] as Episode[]);
    const after = eps.filter((e) => (e.published ?? 0) > (cur.published ?? 0) && !isWatched(e) && (e.audioUrl || e.videoId))
      .sort((a, b) => (a.published ?? 0) - (b.published ?? 0))[0];
    if (!after) return;
    s.notify(t("接着播放：{title}", { title: after.title.slice(0, 40) }));
    start(after);
    return;
  }
  const [next, ...rest] = queue;
  useLibrary.setState({ queue: rest });
  persistQueue(rest);
  useStore.getState().notify(t("接着播放：{title}", { title: next.title.slice(0, 40) }));
  start(next);
}

export const clearQueue = () => {
  useLibrary.setState({ queue: [] });
  persistQueue([]);
};
