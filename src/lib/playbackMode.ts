import type { Episode } from "./api";

export type PlaybackMode = "audio" | "video";
export type PlaybackEpisode = Episode & { audioOnlyVideoId?: string; explicitVideo?: boolean };

export function canPlayEpisodeAudio(ep: Episode, saved: boolean, allowYouTubeAudio: boolean): boolean {
  return !!(ep.audioUrl || saved || (ep.videoId && allowYouTubeAudio));
}

/** Change only the runtime player input, not the episode record or the global preference. */
export function episodeForPlayback(ep: Episode, mode: PlaybackMode, saved: boolean, allowYouTubeAudio: boolean, explicit = false): PlaybackEpisode {
  if (!ep.videoId) return ep;
  if (mode === "video") return explicit ? { ...ep, explicitVideo: true } : ep;
  if (!canPlayEpisodeAudio(ep, saved, allowYouTubeAudio)) return ep;
  return {
    ...ep,
    videoId: undefined,
    // Keep the id as a fallback even with a downloaded copy, in case the cache is removed.
    audioOnlyVideoId: allowYouTubeAudio ? ep.videoId : undefined,
  };
}
