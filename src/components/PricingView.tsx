import { Archive, ArrowRight, Coins, LockKeyhole } from 'lucide-react';
import type { ViewMode } from '../types';

interface PricingViewProps {
  onSelectView: (view: ViewMode) => void;
}

const stages = [
  {
    icon: LockKeyhole,
    title: 'Prepare your archive privately',
    detail: 'Add your files, review the collection, and save the files you want to preserve in My Collections.',
  },
  {
    icon: Coins,
    title: 'Review the one-time fee',
    detail: 'Get an Arweave quote for the eligible files in your collection. It shows the maximum network fee in AR based on file sizes and current rates.',
  },
  {
    icon: Archive,
    title: 'Approve permanent storage',
    detail: 'Aeterna sends the encrypted files after you approve the quote. Once Arweave confirms storage, you can open the preserved archive and its proof.',
  },
];

export function PricingView({ onSelectView }: PricingViewProps) {
  return <section id="pricing-view" className="mx-auto max-w-6xl space-y-6 pb-12 text-[#e8ddf5]">
    <header className="rounded-3xl border border-[#dbbd87]/35 bg-[#171025] bg-[linear-gradient(90deg,#171025_0%,#171025ed_46%,#17102555_100%),url('/aeterna-vault-hero-export.jpg')] bg-cover bg-center p-6 sm:p-10">
      <h1 className="font-cinzel text-3xl font-bold text-[#fff2a8] sm:text-4xl">Permanent storage costs</h1>
      <p className="mt-3 max-w-xl text-base leading-7 text-[#f2e4f6]">Preserving files on Arweave uses a one-time network fee. Open a saved collection to see its current quote before you approve it.</p>
      <div className="mt-6 flex flex-wrap gap-3">
        <button type="button" className="gold-filled-btn inline-flex min-h-11 items-center gap-2 px-4 text-sm" onClick={() => onSelectView('archivist')}>
          Start an archive <ArrowRight size={16} aria-hidden="true" />
        </button>
        <button type="button" className="gold-beveled-btn min-h-11 px-4 text-sm" onClick={() => onSelectView('collections')}>My Collections</button>
      </div>
    </header>
    <ol aria-label="How the quote works" className="grid gap-4 sm:grid-cols-3">
      {stages.map(({ icon: Icon, title, detail }) => <li key={title} className="rounded-2xl border border-[#d6ad70]/25 bg-[#1b122b] p-5">
        <Icon size={22} aria-hidden="true" className="mb-3 text-[#f3d797]" />
        <h2 className="text-base font-semibold text-[#fff0d7]">{title}</h2>
        <p className="mt-2 text-sm leading-6 text-[#e0cfea]">{detail}</p>
      </li>)}
    </ol>
  </section>;
}
