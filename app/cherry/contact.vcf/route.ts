import { cherryContactCard } from '@/lib/services/cherry/contact-card';

export const dynamic = 'force-static';

/** Opened inline, iPhone shows the card with "Create New Contact"; Android downloads it for the contacts app. */
export function GET() {
    return new Response(cherryContactCard(), {
        headers: {
            'Content-Type': 'text/vcard; charset=utf-8',
            'Content-Disposition': 'inline; filename="cherry.vcf"',
            'Cache-Control': 'public, max-age=3600',
        },
    });
}
