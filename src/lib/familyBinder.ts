import type { ArchiveItem } from './archivist';

export const BINDER_PROJECT = 'Family Emergency Binder';
export const BINDER_ACCEPT = 'image/*,application/pdf,.heic,.heif,.md,.txt';
export const BINDER_CATEGORIES = ['Insurance', 'Property records', 'Emergency contacts', 'Other family records', 'Needs review'] as const;
export const BINDER_MIME = 'application/x-aeterna-binder';
export const PRIVATE_BINDER_LIMIT = 100 * 1024 * 1024;
export const PRIVATE_BINDER_NAME = 'family-emergency-binder.aeterna';
export type BinderCategory = typeof BINDER_CATEGORIES[number];
export interface BinderDetails {
  title: string;
  category: BinderCategory;
  renewalDate: string;
}

const rules: [BinderCategory, RegExp][] = [
  ['Insurance', /\binsurance\b|\bpolicy\s*(?:number|holder|declarations)\b|\bcoverage\s+period\b/i],
  ['Property records', /\b(?:property|deed|mortgage|title\s+insurance|closing\s+disclosure|land\s+tax)\b/i],
  ['Emergency contacts', /\bemergency\s*(?:contacts?|phones?|numbers?)\b|\bnext\s+of\s+kin\b/i],
];

export function suggestBinderDetails(filename: string, text: string): BinderDetails {
  const title = filename.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120) || 'Family record';
  const normalized = `${title}\n${text}`;
  const matches = rules.filter(([, pattern]) => pattern.test(normalized));
  const dates = [...text.matchAll(/\b(?:expir(?:es|ation(?:\s+date)?)|renew(?:s|al(?:\s+date)?))\b[ \t:–—-]{0,12}(20\d{2}-\d{2}-\d{2})\b/gi)]
    .map(([, date]) => date)
    .filter(date => {
      const parsed = new Date(`${date}T00:00:00Z`);
      return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date;
    });
  return { title, category: matches.length === 1 ? matches[0][0] : 'Needs review', renewalDate: new Set(dates).size === 1 ? dates[0] : '' };
}

export function makeFamilyBinder(items: ArchiveItem[], title: string, notes: string) {
  const escape = (value: string) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
  const categories = BINDER_CATEGORIES.map(category => {
    const records = items.filter(item => item.binder?.category === category);
    if (!records.length && BINDER_CATEGORIES.indexOf(category) > 2) return '';
    const entries = records.map(({ binder, file }) => `<li><strong>${escape(binder?.title || file.name)}</strong><br>In the encrypted archive as ${escape(file.name)}${binder?.renewalDate ? `<br>Renewal or expiry ${escape(binder.renewalDate)}` : ''}</li>`).join('');
    return `<section><h2>${category}</h2>${entries ? `<ul>${entries}</ul>` : '<p>Missing from this binder. Add a record or write down where it is kept.</p>'}</section>`;
  }).join('');
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><title>${escape(title)} · Family Emergency Binder</title><style>body{max-width:46rem;margin:auto;padding:2rem;background:#faf6eb;color:#261d2b;font:1.1rem/1.55 Georgia,serif}h1,h2{line-height:1.1}h2{break-after:avoid}li{margin:.65rem 0;break-inside:avoid;overflow-wrap:anywhere}p{white-space:pre-wrap;overflow-wrap:anywhere}@media print{body{padding:0;background:white}}</style></head><body><main><h1>Family Emergency Binder</h1><p>${escape(title)}</p><p>${items.length} records in this binder. Keep this printable guide private.</p>${notes ? `<section><h2>Family notes</h2><p>${escape(notes)}</p></section>` : ''}${categories}<section><h2>How to recover a record</h2><ol><li>Find the encrypted .aeterna archive and the Aeterna offline recovery viewer.</li><li>Get the recovery key from the person or place agreed with the vault owner.</li><li>Open the viewer, select the archive, enter the key and choose Verify and recover for the file you need.</li></ol></section></main></body></html>`;
  return new Blob([html], { type: 'text/html;charset=utf-8' });
}
