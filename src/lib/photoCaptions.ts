import { isArchivePhoto, localPhotoCaption, photoPreview, type ArchiveItem } from './archivist';

export interface ReviewItem extends ArchiveItem {
  captionSource?: 'local' | 'ai' | 'edited' | 'saved';
}

export function prepareReviewItem(item: ArchiveItem): ReviewItem {
  if (!isArchivePhoto(item.file)) return item;
  if (item.caption.trim()) return { ...item, captionSource: 'saved' };
  return { ...item, caption: localPhotoCaption(item), captionSource: 'local' };
}

export function needsCaption(item: ReviewItem) {
  return item.included && item.captionSource === 'local';
}

export interface CaptionProgress {
  total: number;
  processed: number;
  running: boolean;
  notice?: string;
}

// Take one snapshot of the user's selection. Recheck it before each upload and
// again on receipt, since the family can exclude photos or edit while we work.
export async function captionSelection(
  readItems: () => ReviewItem[],
  apply: (captions: Map<string, string>) => void,
  progress: (value: CaptionProgress) => void,
  signal: AbortSignal,
) {
  const targets = readItems().filter(needsCaption);
  const ids = new Set(targets.map(item => item.id));
  const unique = new Map(targets.map(item => [item.hash, item.file]));
  const photos = [...unique.entries()];
  if (!photos.length) return;
  let missed = 0;
  let processed = 0;
  const total = photos.length;
  progress({ total, processed, running: true });
  const eligible = () => readItems().filter(item => ids.has(item.id) && needsCaption(item));
  for (let offset = 0; offset < total; offset += 6) {
    if (signal.aborted) return;
    const batch = photos.slice(offset, offset + 6);
    const active = new Set(eligible().map(item => item.hash));
    const previews = await Promise.allSettled(batch.filter(([hash]) => active.has(hash))
      .map(async ([hash, file]) => ({ hash, image: await photoPreview(file, 640) })));
    if (signal.aborted) return;
    const current = new Set(eligible().map(item => item.hash));
    const ready = previews.flatMap(result => result.status === 'fulfilled' && current.has(result.value.hash) ? [result.value] : []);
    missed += previews.filter(result => result.status === 'rejected').length;
    if (ready.length) {
      try {
        const response = await fetch('/api/ai/archivist-captions', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ images: ready.map(entry => entry.image) }),
          signal: AbortSignal.any([signal, AbortSignal.timeout(50_000)]),
        });
        if (response.status === 429) {
          progress({ total, processed, running: false, notice: 'AI caption limit reached. Try the remaining photos later.' });
          return;
        }
        if (!response.ok) throw new Error();
        const { captions } = await response.json();
        if (signal.aborted) return;
        if (!Array.isArray(captions) || captions.length !== ready.length) throw new Error();
        const suggestions = new Map<string, string>();
        ready.forEach(({ hash }, index) => {
          const caption = captions[index];
          if (typeof caption === 'string' && caption.trim()) suggestions.set(hash, caption.trim().slice(0, 400));
          else missed++;
        });
        const updates = new Map<string, string>();
        for (const item of eligible()) {
          const caption = suggestions.get(item.hash);
          if (caption) updates.set(item.id, caption);
        }
        apply(updates);
      } catch {
        if (!signal.aborted) progress({ total, processed, running: false, notice: 'AI captions paused. Your edits and completed captions are saved in this review.' });
        return;
      }
    }
    processed += batch.length;
    progress({ total, processed, running: processed < total,
      notice: missed && processed === total ? 'Some photos could not be captioned. You can retry or edit their captions.' : undefined });
  }
}
