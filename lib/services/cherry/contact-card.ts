import { CHERRY_CONTACT_PHOTO_JPEG_BASE64 } from './contact-photo';

/**
 * The number Cherry's text notices come from. It must match `CHERRY_SOLAPI_SENDER` on the cherry-worker
 * Cloud Run service; change both together.
 */
export const CHERRY_NOTICE_NUMBER = '010-5756-3484';
export const CHERRY_CONTACT_CARD_PATH = '/cherry/contact.vcf';

/** vCard lines longer than 75 octets continue on the next line after a single space (RFC 2426). */
function fold(line: string): string {
    const parts: string[] = [];
    for (let index = 0; index < line.length; index += 74) parts.push(line.slice(index, index + 74));
    return parts.join('\r\n ');
}

/**
 * Saving the sender as a contact is what lets iPhone open the links in our texts and show their previews;
 * it also gives the conversation Cherry's picture.
 */
export function cherryContactCard(): string {
    return [
        'BEGIN:VCARD',
        'VERSION:3.0',
        'N:;체리;;;',
        'FN:체리',
        `TEL;TYPE=CELL:${CHERRY_NOTICE_NUMBER}`,
        'URL:https://cherry.yeosachin.com/',
        'NOTE:체리 새 맞팔 알림 번호',
        fold(`PHOTO;ENCODING=b;TYPE=JPEG:${CHERRY_CONTACT_PHOTO_JPEG_BASE64}`),
        'END:VCARD',
        '',
    ].join('\r\n');
}
