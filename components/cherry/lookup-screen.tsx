'use client';

import type { CherryTargetView } from '@/lib/services/cherry/target-checks';
import { CherryLookupForm } from './lookup-form';
import { CherryBar, CherryFooter } from './shell';
import { cherryLookupShowsAccount, cherryResultMessage, type CherrySubject } from './start-flow-state';
import { CherryTargetResult } from './target-result';

/**
 * The start page as a finished lookup left it, for the operator console: the account card, or the ID field with
 * its red message. It is the page's own markup in preview mode, so nothing here fetches, tracks or navigates.
 */
export function CherryLookupScreen({ target, subject, signedIn }: { target: CherryTargetView; subject: CherrySubject; signedIn: boolean }) {
    return <>
        <main className="ch-column">
            <CherryBar link={signedIn ? { href: '/cherry/home', label: '내 서비스' } : undefined} />
            {cherryLookupShowsAccount(target)
                // Whether the member's reservation was confirmed then is not kept, so the fold shows as for most visitors.
                ? <CherryTargetResult preview target={target} subject={subject} signedIn={signedIn} reservationVerified={false} />
                : <CherryLookupForm subject={subject} username={target.username} message={cherryResultMessage(target.result ?? 'unavailable')}
                    notFound={target.result === 'not_found'} busy={false} />}
        </main>
        <CherryFooter live />
    </>;
}
