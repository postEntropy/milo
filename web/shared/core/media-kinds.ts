/** What every surface here can show as a picture inline. */
const IMAGES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])
/** Video formats browsers can play inline. */
const VIDEOS = new Set(['video/mp4', 'video/webm', 'video/ogg', 'video/quicktime'])
/** Audio formats browsers can play inline. */
const AUDIO = new Set(['audio/mpeg', 'audio/mp4', 'audio/aac', 'audio/flac', 'audio/wav', 'audio/ogg', 'audio/webm'])

function baseMime(mimeType: string): string {
  return mimeType.split(';', 1)[0]?.trim().toLowerCase() ?? ''
}

export function isImage(mimeType: string): boolean {
  return IMAGES.has(baseMime(mimeType))
}

export function isVideo(mimeType: string): boolean {
  return VIDEOS.has(baseMime(mimeType))
}

export function isAudio(mimeType: string): boolean {
  return AUDIO.has(baseMime(mimeType))
}
