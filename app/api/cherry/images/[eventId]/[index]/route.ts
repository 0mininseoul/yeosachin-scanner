import { z } from 'zod';
import { CHERRY_REPORT_POST_IMAGES, readCherryImage } from '@/lib/services/cherry/images';
import { loadMemberImage } from '@/lib/services/cherry/mutual-report';
import { cherryReportReader } from '@/lib/services/cherry/report-access';
import { cherryJson, cherryUser } from '@/lib/services/cherry/session';

const parameters = z.object({ eventId: z.string().uuid(), index: z.coerce.number().int().min(0).max(CHERRY_REPORT_POST_IMAGES) });

export async function GET(_request: Request, context: { params: Promise<{ eventId: string; index: string }> }) {
    const parsed = parameters.safeParse(await context.params);
    const user = await cherryUser();
    if (!parsed.success || !user) return cherryJson({ code: 'NOT_FOUND' }, 404);
    try {
        // Checked on every request: an old link stops working the moment the account is reported.
        const reader = await cherryReportReader(user.id, { event: parsed.data.eventId });
        const image = await loadMemberImage(parsed.data.eventId, parsed.data.index, reader);
        if (image?.suspended) return cherryJson({ code: 'SUSPENDED' }, 403);
        if (!image?.key) return cherryJson({ code: 'NOT_FOUND' }, 404);
        return new Response(new Uint8Array(await readCherryImage(image.key)), {
            headers: {
                'Content-Type': 'image/webp', 'Cache-Control': 'private, no-store',
                'X-Content-Type-Options': 'nosniff', 'X-Robots-Tag': 'noindex, noimageindex',
            },
        });
    } catch {
        return cherryJson({ code: 'UNAVAILABLE' }, 503);
    }
}
