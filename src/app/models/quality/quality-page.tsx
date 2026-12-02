import Link from 'next/link';
import { notFound } from 'next/navigation';
import { ArrowLeft } from 'lucide-react';
import { getLocale } from '@/lib/i18n/server';
import { pickMessages } from '@/lib/i18n';
import { Logo } from '@/components/brand/Logo';
import { readQualityBoardVisibility } from '@/lib/model-quality/settings';
import { qualityMessages } from './messages';
import { QualityBoard } from './quality-board';

export async function ModelQualityPage({ embedded = false }: { embedded?: boolean }) {
    if (!(await readQualityBoardVisibility())) notFound();
    const locale = await getLocale();
    const t = pickMessages(qualityMessages, locale);
    const body = (
        <>
            <Link
                href={embedded ? '/workspace/models' : '/models'}
                className="mb-5 inline-flex min-h-11 items-center gap-2 rounded-lg px-2 text-sm text-muted-ink hover:bg-paper-muted hover:text-navy focus-visible:outline-2 focus-visible:outline-brand-accent"
            >
                <ArrowLeft size={16} aria-hidden="true" />
                {t.back}
            </Link>
            <QualityBoard locale={locale} />
        </>
    );
    if (embedded) return <section className="mx-auto w-full max-w-6xl">{body}</section>;

    return (
        <main className="min-h-screen bg-paper px-4 py-8 sm:px-6">
            <div className="mx-auto w-full max-w-6xl">
                <div className="mb-3">
                    <Logo variant="primary-flat" size={28} />
                </div>
                {body}
            </div>
        </main>
    );
}
