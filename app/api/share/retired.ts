export function retiredResultShareResponse(): Response {
    return Response.json({ error: 'RESULT_SHARING_DISABLED' }, {
        status: 410,
        headers: {
            'Cache-Control': 'private, no-store',
            'X-Robots-Tag': 'noindex, nofollow',
        },
    });
}
