import type { ArchivistItem } from '../src/lib/archivistTypes';
import { query } from './db';

export const ARCHIVIST_SOURCE_LIMIT = 8000;

export interface ArchivistSource extends ArchivistItem {
  album?: string;
  duplicateKey?: string;
  previewKey?: string;
  imagePreview?: { objectKey: string; mimeType: string; size: number };
}

interface StoredMedia {
  id: string;
  original_name: string;
  content_type: string;
  size_bytes: string;
  captured_at: Date | null;
  album_name: string | null;
  preview_key: string | null;
  object_key: string;
}

interface VaultMemory {
  id?: unknown;
  mediaId?: unknown;
  title?: unknown;
  description?: unknown;
  date?: unknown;
  sourceCreatedAt?: unknown;
  albumName?: unknown;
  mediaType?: unknown;
  imageUrl?: unknown;
  videoUrl?: unknown;
  thumbnailUrl?: unknown;
}

export function textField(value: unknown, maximum: number): string {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, maximum).trim() : '';
}

function dateFrom(value: unknown): string {
  if (value instanceof Date && Number.isFinite(value.valueOf())) return value.toISOString().slice(0, 10);
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}(?:T|$)/.test(value)) return '';
  const date = new Date(value.slice(0, 10) + 'T00:00:00Z');
  const normalized = Number.isFinite(date.valueOf()) ? date.toISOString().slice(0, 10) : '';
  return normalized === value.slice(0, 10) ? normalized : '';
}

function dateInCameraName(value: string) {
  const stamp = /(?:^|[^0-9])((?:19|20)\d{2})[-_]?([01]\d)[-_]?([0-3]\d)(?:[^0-9]|$)/.exec(value);
  return stamp ? dateFrom(stamp[1] + '-' + stamp[2] + '-' + stamp[3]) : '';
}

function eligibleNote(value: VaultMemory) {
  return value && typeof value === 'object' && typeof value.id === 'string' && value.id.trim() && value.id.length <= 175 && !/^mem-[1-6]$/.test(value.id)
    && !value.mediaId && !value.imageUrl && !value.videoUrl && !value.thumbnailUrl
    && Boolean(textField(value.title, 140) || textField(value.description, 360));
}

async function vaultMemories(owner: string): Promise<VaultMemory[]> {
  const [row] = await query<{data: {memories?: VaultMemory[]}}>('SELECT data FROM vault_snapshots WHERE user_id = $1', [owner]);
  return Array.isArray(row?.data?.memories) ? row.data.memories : [];
}

const READY_MEDIA = "user_id = $1 AND status = 'ready' AND deleted_at IS NULL";
const ALBUM_LABEL = "btrim(left(btrim(regexp_replace(COALESCE(album_name, ''), '[[:space:]]+', ' ', 'g')), 100))";

export async function archivistSourceOverview(owner: string) {
  const [storedAlbums, memories] = await Promise.all([
    query<{name: string; count: number}>(
      "SELECT MIN(" + ALBUM_LABEL + ") AS name, COUNT(*)::integer AS count FROM media_objects WHERE " + READY_MEDIA
        + " GROUP BY lower(" + ALBUM_LABEL + ")",
      [owner],
    ),
    vaultMemories(owner),
  ]);
  const albums = new Map<string, {name: string; count: number}>();
  function add(name: string, count: number) {
    const key = name.toLowerCase();
    const match = albums.get(key);
    if (match) match.count += count;
    else albums.set(key,{name,count});
  }
  for (const row of storedAlbums) add(textField(row.name,100),row.count);
  const notes = new Set<unknown>();
  for (const memory of memories) {
    if (!eligibleNote(memory) || notes.has(memory.id)) continue;
    notes.add(memory.id);
    add(textField(memory.albumName,100),1);
  }
  const all = [...albums.values()];
  return {
    sourceCount: all.reduce((total,album) => total + album.count,0),
    sourceAlbums: all.filter(album => album.name).sort((a,b) => a.name.localeCompare(b.name)),
  };
}

function kindOf(type: string): ArchivistItem['kind'] {
  if (type.startsWith('image/')) return 'photo';
  if (type.startsWith('video/')) return 'video';
  return 'document';
}

function proposedTitle(name: string, kind: ArchivistItem['kind']) {
  const title = name.replace(/\.[a-z0-9]{2,8}$/i, '').replace(/[_-]+/g, ' ').trim();
  return /^(?:img|image|dscn?|dscf|dsc|pxl|mvimg|vid|mvi|pict|photo)?\s*[\d ]+(?:\s+copy(?:\s+\d+)?)?$/i.test(title)
    ? (kind === 'photo' ? 'Family photo' : kind === 'video' ? 'Family video' : 'Family record')
    : title;
}

export async function archivistSources(owner: string, sourceAlbum: string): Promise<{items: ArchivistSource[]; total: number}> {
  const albumKey = sourceAlbum.toLowerCase();
  const [media, memories] = await Promise.all([
    query<StoredMedia & {source_total: number}>(
      'SELECT id, original_name, content_type, size_bytes, captured_at, album_name, object_key,' +
      " COALESCE(thumbnail_variants->>'small', thumbnail_object_key) AS preview_key, COUNT(*) OVER()::integer AS source_total" +
      ' FROM media_objects WHERE ' + READY_MEDIA + " AND ($3 = '' OR lower(" + ALBUM_LABEL + ") = lower($3))"
        + ' ORDER BY COALESCE(captured_at, created_at) DESC, id LIMIT $2',
      [owner, ARCHIVIST_SOURCE_LIMIT, sourceAlbum],
    ),
    vaultMemories(owner),
  ]);
  const byMediaId = new Map(memories.filter(memory => memory && typeof memory.mediaId === 'string').map(memory => [memory.mediaId, memory]));
  const items = media.map<ArchivistSource>(row => {
    const memory = byMediaId.get(row.id);
    const id = 'media:' + row.id;
    const kind = kindOf(row.content_type);
    const mediaUrl = '/api/media/' + encodeURIComponent(row.id);
    const name = textField(row.original_name, 140);
    const title = proposedTitle(textField(memory?.title, 140) || name, kind) || 'Untitled memory';
    return {
      id,
      title,
      caption: textField(memory?.description, 360) || title,
      date: dateFrom(memory?.sourceCreatedAt) || dateFrom(row.captured_at) || dateFrom(memory?.date) || dateInCameraName(name),
      kind,
      mediaUrl,
      thumbnailUrl: row.preview_key ? mediaUrl + '/thumbnail?size=small' : kind === 'photo' ? mediaUrl : undefined,
      album: textField(row.album_name, 100) || textField(memory?.albumName, 100),
      duplicateKey: name && row.size_bytes ? name.toLowerCase().replace(/(?:\s+\(\d+\)|[ _-]+copy(?:[ _-]+\d+)?)(?=\.[^.]+$)/i, '') + '|' + row.content_type + '|' + row.size_bytes : undefined,
      previewKey: row.preview_key || undefined,
      imagePreview: kind === 'photo' ? {objectKey:row.object_key,mimeType:row.content_type,size:Number(row.size_bytes)} : undefined,
    };
  });
  const seenNotes = new Set<unknown>();
  for (const note of memories) {
    if (!eligibleNote(note) || seenNotes.has(note.id) || (albumKey && textField(note.albumName,100).toLowerCase() !== albumKey)) continue;
    seenNotes.add(note.id);
    if (items.length >= ARCHIVIST_SOURCE_LIMIT) continue;
    const title = textField(note.title, 140) || 'Family note';
    items.push({
      id: 'note:' + String(note.id),
      title,
      caption: textField(note.description, 360) || title,
      date: dateFrom(note.date),
      kind: 'document',
      album: textField(note.albumName, 100),
    });
  }
  return {items, total: (media[0]?.source_total || 0) + seenNotes.size};
}
