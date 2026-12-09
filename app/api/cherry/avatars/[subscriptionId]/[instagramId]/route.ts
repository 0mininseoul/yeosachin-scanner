import { z } from 'zod';
import { readCherryImage } from '@/lib/services/cherry/images';
import { loadMemberAvatar } from '@/lib/services/cherry/mutual-report';
import { cherryReportReader } from '@/lib/services/cherry/report-access';
import { cherryJson, cherryUser } from '@/lib/services/cherry/session';

const parameters = z.object({ subscriptionId: z.string().uuid(), instagramId: z.string().regex(/^[1-9]\d{0,30}$/) });

/** A profile picture in the member's own mutual report. The address carries the picture's version, so it may be kept. */
export async function GET(_request: Request, context: { params: Promise<{ subscriptionId: string; instagramId: string }> }) {
    const parsed = parameters.safeParse(await context.params);
    const user = await cherryUser();
    if (!parsed.success || !user) return cherryJson({ code: 'NOT_FOUND' }, 404);
    try {
        const reader = await cherryReportReader(user.id, { subscriptionOrReport: parsed.data.subscriptionId });
        const image = await loadMemberAvatar(parsed.data.subscriptionId, parsed.data.instagramId, reader);
        if (image?.suspended) return cherryJson({ code: 'SUSPENDED' }, 403);
        if (!image?.key) return cherryJson({ code: 'NOT_FOUND' }, 404);
        return new Response(new Uint8Array(await readCherryImage(image.key)), {
            headers: {
                'Content-Type': 'image/webp', 'Cache-Control': 'private, max-age=3600',
                'X-Content-Type-Options': 'nosniff', 'X-Robots-Tag': 'noindex, noimageindex',
            },
        });
    } catch {
        return cherryJson({ code: 'UNAVAILABLE' }, 503);
    }
}
