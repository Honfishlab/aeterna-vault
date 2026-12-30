import { Archive, ArrowDown, ArrowRight, ClipboardCheck, FolderHeart, Images, LockKeyhole } from 'lucide-react';
import beachCover from '../../assets/memories/beach.jpg?url';
import birthdayCover from '../../assets/memories/birthday.jpg?url';
import weddingCover from '../../assets/memories/wedding.jpg?url';
import type { UserProfile } from '../types';

interface LandingViewProps {
  currentUser: UserProfile | null;
}

const steps = [
  { icon: Images, title: 'Add files', detail: 'Upload photos, videos, and records from your device. Aeterna keeps these copies in temporary private storage while you work.' },
  { icon: ClipboardCheck, title: 'Review your archive', detail: 'Choose what to preserve. See the one-time Arweave network fee before you approve permanent storage.' },
  { icon: Archive, title: 'Open or recover your archive', detail: 'After Arweave confirms storage, save the receipt and a recovery kit you can open without Aeterna.' },
];

const sampleAlbums = [
  { cover: beachCover, title: 'Evening at the beach', description: 'A family walking along the shore at sunset.' },
  { cover: birthdayCover, title: 'Birthday dinner', description: 'A child blowing out candles with family nearby.' },
  { cover: weddingCover, title: 'Wedding day', description: 'An embrace during a wedding celebration.' },
];

export function LandingView({ currentUser }: LandingViewProps) {
  return (
    <div id="landing-view" className="bg-[#10091b] text-[#f3eaf8]">
      <section aria-labelledby="archivist-intro" className="relative isolate flex min-h-[34rem] items-center overflow-hidden border-b border-[#dfb260]/25 sm:min-h-[39rem]">
        <img alt="" src="/aeterna-vault-hero-export.jpg" fetchPriority="high" className="absolute inset-0 -z-20 h-full w-full object-cover object-[63%_center]" />
        <div aria-hidden="true" className="absolute inset-0 -z-10 bg-[linear-gradient(90deg,rgba(15,8,28,.98)_0%,rgba(15,8,28,.89)_36%,rgba(15,8,28,.38)_72%,rgba(15,8,28,.12)_100%),linear-gradient(0deg,rgba(15,8,28,.9),transparent_38%)] max-sm:bg-[linear-gradient(90deg,rgba(15,8,28,.91),rgba(15,8,28,.7)),linear-gradient(0deg,rgba(15,8,28,.88),transparent)]" />
        <div className="mx-auto w-full max-w-7xl px-6 py-16 sm:px-12 xl:px-16">
          <p className="mb-5 flex items-center gap-2.5 text-sm font-semibold text-[#f4d48b]"><Archive size={17} aria-hidden="true" /> Aeterna Vault</p>
          <h1 id="archivist-intro" className="max-w-[15ch] font-cinzel text-[clamp(2.45rem,6.3vw,5.1rem)] font-semibold leading-[1.05] tracking-[-.065em] text-[#fff2cf]">A permanent archive for what matters to you</h1>
          <p className="mt-6 max-w-lg text-[1.05rem] leading-8 text-[#ece2f2]">Choose the files you want to preserve. After you approve a one-time network fee, Aeterna sends an encrypted copy to Arweave for permanent storage, with no recurring Arweave storage bill.</p>
          <div className="mt-8 flex flex-wrap items-center gap-x-5 gap-y-3">
            <a id="landing-create-vault" href={currentUser ? '/#archivist' : '/#signup'} className="inline-flex min-h-12 items-center gap-3 rounded-xl bg-[#f5d77f] px-5 py-3 text-sm font-bold text-[#211229] transition-colors hover:bg-[#ffe6a8] focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[#f5d77f]">
              {currentUser ? 'Open My Permanent Archive' : 'Start my archive'}<ArrowRight size={17} aria-hidden="true" />
            </a>
            <a href="#how-it-works" className="inline-flex min-h-11 items-center gap-2 text-sm font-semibold text-[#fff2cf] underline-offset-4 hover:underline">
              How it works <ArrowDown size={15} aria-hidden="true" />
            </a>
            {!currentUser && <a href="/#login" className="inline-flex min-h-11 items-center text-sm font-semibold text-[#f5d77f] underline-offset-4 hover:underline">Sign in</a>}
          </div>
        </div>
      </section>

      <section id="how-it-works" aria-labelledby="archive-steps" className="mx-auto max-w-7xl scroll-mt-28 px-6 py-14 sm:px-12 sm:py-19 xl:px-16">
        <h2 id="archive-steps" className="font-cinzel text-3xl font-semibold text-[#fff2cf] sm:text-4xl">How it works</h2>
        <div className="mt-5 grid gap-x-9 md:grid-cols-3">
          {steps.map(({ icon: Icon, title, detail }) => (
            <article key={title} className="border-t border-[#dfb260]/25 py-5 md:py-7">
              <Icon size={25} strokeWidth={1.6} className="mb-4 text-[#edc876]" aria-hidden="true" />
              <h3 className="font-sans text-lg font-semibold text-[#fff2cf]">{title}</h3>
              <p className="mt-2 max-w-[36ch] text-sm leading-7 text-[#cfc0df]">{detail}</p>
            </article>
          ))}
        </div>
      </section>

      <section aria-labelledby="archive-sample" className="border-y border-[#dfb260]/20 bg-[#1a1027]">
        <div className="mx-auto max-w-7xl px-6 py-11 sm:px-12 sm:py-15 xl:px-16">
          <div className="flex flex-wrap items-baseline justify-between gap-3">
            <h2 id="archive-sample" className="inline-flex items-center gap-3 font-cinzel text-2xl font-semibold text-[#fff2cf] sm:text-3xl"><FolderHeart size={25} strokeWidth={1.5} className="shrink-0 text-[#edc876]" aria-hidden="true" /> A sample personal archive</h2>
          </div>
          <div className="mt-7 grid grid-cols-1 gap-5 sm:grid-cols-3">
            {sampleAlbums.map(({ cover, title, description }) => (
              <figure key={title} className="overflow-hidden rounded-xl border border-[#dfb260]/22 bg-[#130c20]">
                <img loading="lazy" src={cover} alt="" className="aspect-[7/4] w-full object-cover" />
                <figcaption className="space-y-1 p-4">
                  <p className="font-semibold text-[#fff2cf]">{title}</p>
                  <p className="text-sm leading-6 text-[#dacde6]">{description}</p>
                </figcaption>
              </figure>
            ))}
          </div>
        </div>
      </section>

      <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-4 px-6 py-9 sm:px-12 xl:px-16">
        <p className="flex items-center gap-2 text-sm text-[#e2d4ed]"><LockKeyhole size={16} className="text-[#edc876]" aria-hidden="true" /> Upload and review happen in your private vault.</p>
        <div className="flex flex-wrap items-center gap-5 text-sm font-semibold text-[#f4d48b]">
          <a href="/#pricing" className="inline-flex min-h-11 items-center underline-offset-4 hover:underline">Permanent storage costs</a>
          <a href="/family-recovery" className="inline-flex min-h-11 items-center underline-offset-4 hover:underline">Archive recovery</a>
        </div>
      </div>
    </div>
  );
}
